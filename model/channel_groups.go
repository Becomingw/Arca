package model

import (
	"errors"
	"maps"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/QuantumNous/new-api/common"
	"github.com/QuantumNous/new-api/setting/ratio_setting"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
)

// Channel creation and changes to the routing groups use the same option row
// as their transaction lock, so a concurrent creation cannot miss a new group.
func channelGroupOption(tx *gorm.DB) (Option, error) {
	row := Option{Key: "GroupRatio", Value: ratio_setting.GroupRatio2JSONString()}
	if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&row).Error; err != nil {
		return Option{}, err
	}
	var current Option
	err := lockForUpdate(tx).Where(&Option{Key: row.Key}).Take(&current).Error
	return current, err
}

func channelGroupNames(value string) ([]string, error) {
	var ratios map[string]float64
	if err := common.UnmarshalJsonStr(value, &ratios); err != nil {
		return nil, err
	}
	names := slices.Sorted(maps.Keys(ratios))
	for _, name := range names {
		if name == "" || strings.Contains(name, ",") || name != strings.TrimSpace(name) {
			return nil, errors.New("routing group names must be nonempty and cannot contain commas or surrounding whitespace")
		}
	}
	return names, nil
}

func sharedChannelGroups(names []string) (string, error) {
	joined := strings.Join(names, ",")
	if joined == "" || utf8.RuneCountInString(joined) > 64 {
		return "", errors.New("the channel group list must contain between 1 and 64 characters")
	}
	return joined, nil
}

// Channels previously assigned to every group follow membership changes.
// Explicit subsets retain their routing settings and existing ability rows.
func saveChannelGroupRatio(tx *gorm.DB, value string) error {
	current, err := channelGroupOption(tx)
	if err != nil {
		return err
	}
	oldNames, err := channelGroupNames(current.Value)
	if err != nil {
		return err
	}
	names, err := channelGroupNames(value)
	if err != nil {
		return err
	}
	if !slices.Equal(oldNames, names) {
		var channels []Channel
		if err := lockForUpdate(tx).Select("id", "group", "models", "status", "priority", "weight", "tag").Order("id").Find(&channels).Error; err != nil {
			return err
		}
		var added, removed []string
		for _, name := range names {
			if !slices.Contains(oldNames, name) {
				added = append(added, name)
			}
		}
		for _, name := range oldNames {
			if !slices.Contains(names, name) {
				removed = append(removed, name)
			}
		}
		for _, ch := range channels {
			groups := ch.GetGroups()
			slices.Sort(groups)
			if !slices.Equal(groups, oldNames) {
				continue
			}
			joined, err := sharedChannelGroups(names)
			if err != nil {
				return err
			}
			if err := tx.Model(&Channel{}).Where("id = ?", ch.Id).UpdateColumn("group", joined).Error; err != nil {
				return err
			}
			if len(removed) > 0 {
				if err := tx.Where("channel_id = ? AND "+commonGroupCol+" IN ?", ch.Id, removed).Delete(&Ability{}).Error; err != nil {
					return err
				}
			}
			if len(added) > 0 {
				ch.Group = strings.Join(added, ",")
				if err := ch.AddAbilities(tx); err != nil {
					return err
				}
			}
		}
	}
	return tx.Model(&current).UpdateColumn("value", value).Error
}
