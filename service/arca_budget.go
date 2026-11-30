package service

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"strings"
	"time"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/i18n"
	"github.com/QuantumNous/new-api/model"
	relaycommon "github.com/QuantumNous/new-api/relay/common"
	"github.com/QuantumNous/new-api/relaykit/types"
	"github.com/QuantumNous/new-api/setting/reasoning"
	"github.com/gin-gonic/gin"
)

const arcaRelayEntitlementKey = "arca_relay_entitlements"

type arcaRelayEntitlement struct {
	policy    model.ArcaEntitlementPolicy
	effective model.ArcaEffectiveEntitlement
}

type arcaRequestBudget struct {
	tracked       bool
	userID        int
	requestID     string
	alias         string
	entitlement   arcaRelayEntitlement
	authorization model.ArcaManagedAuthorization
}

func loadArcaRelayEntitlement(c *gin.Context, userID int) (arcaRelayEntitlement, error) {
	if c != nil {
		if cached, ok := c.Get(arcaRelayEntitlementKey); ok {
			if entitlement, ok := cached.(arcaRelayEntitlement); ok {
				return entitlement, nil
			}
		}
	}
	var ctx context.Context = context.Background()
	if c != nil && c.Request != nil {
		ctx = c.Request.Context()
	}
	policy, _, err := model.LoadArcaEntitlementPolicy(ctx)
	if err != nil {
		return arcaRelayEntitlement{}, err
	}
	effective, err := policy.EffectiveForUser(userID)
	if err != nil {
		return arcaRelayEntitlement{}, err
	}
	entitlement := arcaRelayEntitlement{policy: policy, effective: effective}
	if c != nil {
		c.Set(arcaRelayEntitlementKey, entitlement)
	}
	return entitlement, nil
}

func CheckArcaRelayEntitlement(c *gin.Context, alias string) *types.NewAPIError {
	userID := c.GetInt("id")
	if userID <= 0 || !model.ArcaEntitlementRuntimeEnabled() {
		return nil
	}
	entitlement, err := loadArcaRelayEntitlement(c, userID)
	if err != nil {
		return arcaBudgetAPIError(err)
	}
	if !entitlement.effective.ModelAccess.Allows(alias) {
		return arcaModelAccessError(c, alias, entitlement.effective.ModelAccess)
	}
	path := c.Request.URL.Path
	// These legacy transports settle through wallet-specific paths. Require
	// the managed per-request ledger before dispatching them.
	if path == "/v1/realtime" || strings.Contains(path, "/mj/") {
		return types.NewErrorWithStatusCode(errors.New("request format is unavailable with managed entitlements"),
			types.ErrorCodeAccessDenied, http.StatusForbidden, types.ErrOptionWithSkipRetry(), types.ErrOptionWithNoRecordErrorLog())
	}
	return nil
}

func arcaModelAccessError(c *gin.Context, alias string, access model.ArcaModelAccess) *types.NewAPIError {
	key := "arca.access.model_denied"
	if access.Mode == "deny_all" {
		key = "arca.access.all_denied"
	}
	return types.NewErrorWithStatusCode(errors.New(i18n.T(c, key, map[string]any{"Model": alias})), types.ErrorCodeAccessDenied,
		http.StatusForbidden, types.ErrOptionWithSkipRetry(), types.ErrOptionWithNoRecordErrorLog())
}

// ArcaBudgetAlias resolves the ledger alias for a public relay model name.
func ArcaBudgetAlias(policy model.ArcaEntitlementPolicy, effective model.ArcaEffectiveEntitlement, alias string) string {
	// An explicit model or family alias can distinguish a literal suffix.
	if _, ok := effective.Allocation.Models[alias]; ok {
		return alias
	}
	for _, family := range policy.ModelFamilies {
		for _, member := range family.Models {
			if member == alias {
				return alias
			}
		}
	}
	return reasoning.BaseModelName(alias)
}

func reserveArcaRequestBudget(c *gin.Context, info *relaycommon.RelayInfo, quota int) (*arcaRequestBudget, *types.NewAPIError) {
	if info == nil || info.UserId <= 0 || !model.ArcaEntitlementRuntimeEnabled() {
		return nil, nil
	}
	entitlement, err := loadArcaRelayEntitlement(c, info.UserId)
	if err != nil {
		return nil, arcaBudgetAPIError(err)
	}
	if !entitlement.effective.ModelAccess.Allows(info.OriginModelName) {
		return nil, arcaModelAccessError(c, info.OriginModelName, entitlement.effective.ModelAccess)
	}
	budget := &arcaRequestBudget{
		tracked: true, userID: info.UserId, requestID: info.RequestId,
		alias: ArcaBudgetAlias(entitlement.policy, entitlement.effective, info.OriginModelName), entitlement: entitlement,
		authorization: model.ArcaManagedAuthorization{
			PublicAlias: info.OriginModelName, Unbounded: entitlement.effective.Allocation.Unlimited,
		},
	}
	now := time.Now()
	windows, err := entitlement.policy.Windows(entitlement.effective, budget.alias, now)
	if err != nil {
		return nil, arcaBudgetAPIError(err)
	}
	// Older installations could intentionally fund an allocation with no
	// configured limits. Preserve that meaning when no named plan was selected.
	if len(windows) == 0 && entitlement.effective.SubscriptionID == "" && entitlement.effective.Allocation.InternalFunding {
		allWindows, err := entitlement.policy.Windows(entitlement.effective, "", now)
		if err != nil {
			return nil, arcaBudgetAPIError(err)
		}
		budget.authorization.Unbounded = len(allWindows) == 0
	}
	var ctx context.Context = context.Background()
	if c != nil && c.Request != nil {
		ctx = c.Request.Context()
	}
	if err := model.ReserveArcaManagedBudget(ctx, budget.userID, budget.requestID, budget.alias, quota, windows, now, info.ArcaFreeBudget, budget.authorization); err != nil {
		return nil, budget.admissionError(err, i18n.StatedLang(c))
	}
	return budget, nil
}

func (b *arcaRequestBudget) reserve(quota int, lang string) error {
	if b == nil || !b.tracked {
		return nil
	}
	now := time.Now()
	windows, err := b.entitlement.policy.Windows(b.entitlement.effective, b.alias, now)
	if err != nil {
		return arcaBudgetAPIError(err)
	}
	if err := model.ReserveArcaManagedBudget(context.Background(), b.userID, b.requestID, b.alias, quota, windows, now, true, b.authorization); err != nil {
		return b.admissionError(err, lang)
	}
	return nil
}

func (b *arcaRequestBudget) finish(actualQuota *int) error {
	if b == nil || !b.tracked {
		return nil
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	return model.FinishArcaBudget(ctx, b.userID, b.requestID, actualQuota)
}

// PrepareArcaFreeBilling records price and attribution without choosing
// or touching a wallet or subscription for a zero-price request.
func PrepareArcaFreeBilling(c *gin.Context, info *relaycommon.RelayInfo) *types.NewAPIError {
	budget, err := reserveArcaRequestBudget(c, info, 0)
	if err != nil {
		return err
	}
	if budget != nil {
		info.ArcaFreeBudget = budget.tracked
		info.BillingSource = BillingSourceOrganization
	}
	return nil
}

func HasArcaBudgetReservation(info *relaycommon.RelayInfo) bool {
	session, ok := info.Billing.(*BillingSession)
	return info.ArcaFreeBudget || ok && session.arcaBudget != nil && session.arcaBudget.tracked
}

func ReserveArcaSelectedGroup(c *gin.Context, info *relaycommon.RelayInfo, quota int) *types.NewAPIError {
	if quota <= 0 {
		return nil
	}
	if info.ArcaFreeBudget {
		// A previously free request now has a positive price. Select a
		// normal paid funding source using the original billing preference.
		info.PriceData.FreeModel = false
		return PreConsumeBilling(c, quota, info)
	}
	if session, ok := info.Billing.(*BillingSession); ok {
		if err := session.arcaBudget.reserve(quota, session.lang); err != nil {
			var apiErr *types.NewAPIError
			if errors.As(err, &apiErr) {
				return apiErr
			}
			return arcaBudgetAPIError(err)
		}
	}
	return nil
}

func ReleaseArcaFreeBudget(info *relaycommon.RelayInfo) {
	if err := finishArcaFreeBudget(info, nil); err != nil {
		common.SysError(common.LogText("failed to release an organization budget reservation"))
	}
}

func finishArcaFreeBudget(info *relaycommon.RelayInfo, actualQuota *int) error {
	if info == nil || !info.ArcaFreeBudget {
		return nil
	}
	budget := &arcaRequestBudget{userID: info.UserId, requestID: info.RequestId, tracked: true}
	err := budget.finish(actualQuota)
	if err == nil {
		info.ArcaFreeBudget = false
	}
	return err
}

func finishArcaTaskBudget(task *model.Task, actualQuota *int) {
	if !model.ArcaEntitlementRuntimeEnabled() || task.PrivateData.Execution == nil || task.PrivateData.Execution.RequestID == "" {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := model.FinishArcaTaskBudget(ctx, task.UserId, task.PrivateData.Execution.RequestID, actualQuota); err != nil {
		common.SysError(common.LogText("failed to settle an organization task budget"))
	}
}

func (b *arcaRequestBudget) admissionError(err error, lang string) *types.NewAPIError {
	var denial *model.ArcaBudgetDenial
	if !errors.As(err, &denial) {
		return arcaBudgetAPIError(err)
	}
	dollars := func(micros int64) string { return fmt.Sprintf("$%d.%06d", micros/1000000, micros%1000000) }
	args := map[string]any{"Model": b.authorization.PublicAlias, "Required": dollars(denial.RequiredMicros), "Grant": dollars(denial.GrantAvailableMicros)}
	status, code, key := http.StatusPaymentRequired, types.ErrorCodeInsufficientUserQuota, "arca.budget.unfunded"
	if w := denial.Window; w != nil {
		status, code, key = http.StatusTooManyRequests, types.ErrorCodeArcaBudgetWindowExceeded, "arca.budget.window"
		name := w.Name
		if w.Scope == "family" {
			if family := b.entitlement.policy.ModelFamilies[name]; family.Name != "" {
				name = family.Name
			}
		}
		args["Scope"] = i18n.Translate(lang, "arca.budget.scope."+w.Scope, map[string]any{"Name": name})
		args["Period"] = i18n.Translate(lang, "arca.budget.period."+w.Period)
		args["Limit"], args["Remaining"] = dollars(w.LimitMicros), dollars(w.RemainingMicros)
	}
	return types.NewErrorWithStatusCode(errors.New(i18n.Translate(lang, key, args)), code, status, types.ErrOptionWithSkipRetry(), types.ErrOptionWithNoRecordErrorLog())
}

func arcaBudgetAPIError(err error) *types.NewAPIError {
	switch {
	case errors.Is(err, model.ErrArcaEntitlementConflict):
		return types.NewErrorWithStatusCode(err, types.ErrorCodeInvalidRequest, http.StatusConflict, types.ErrOptionWithSkipRetry())
	default:
		return types.NewErrorWithStatusCode(errors.New("organization policy unavailable"), types.ErrorCodeQueryDataError,
			http.StatusServiceUnavailable, types.ErrOptionWithSkipRetry())
	}
}
