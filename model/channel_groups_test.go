package model

import (
	"github.com/glebarez/sqlite"
	"github.com/stretchr/testify/require"
	"gorm.io/gorm"
	"path/filepath"
	"testing"
)

func TestSharedChannelGroupsFollowGroupRatio(t *testing.T) {
	db, err := gorm.Open(sqlite.Open(filepath.Join(t.TempDir(), "pool.db")), &gorm.Config{})
	require.NoError(t, err)
	previous := DB
	DB = db
	t.Cleanup(func() { DB = previous })
	require.NoError(t, db.AutoMigrate(&Option{}, &Channel{}, &Ability{}, &SystemTask{}))
	require.NoError(t, db.Create(&Option{Key: "GroupRatio", Value: `{"default":1,"team":1}`}).Error)
	channels := []Channel{{Name: "shared", Models: "chat", Status: 1}, {Name: "restricted", Group: "team", Models: "chat", Status: 1}, {Name: "disabled", Models: "chat", Status: 2}}
	require.NoError(t, BatchInsertChannels(channels))
	require.Equal(t, "default,team", channels[0].Group)
	require.NoError(t, db.Transaction(func(tx *gorm.DB) error { return saveChannelGroupRatio(tx, `{"team":1,"research":1}`) }))
	var actual []Channel
	require.NoError(t, db.Order("id").Find(&actual).Error)
	require.Equal(t, "research,team", actual[0].Group)
	require.Equal(t, "team", actual[1].Group)
	require.Equal(t, "research,team", actual[2].Group)
	var abilities []Ability
	require.NoError(t, db.Order("channel_id").Find(&abilities).Error)
	require.Len(t, abilities, 5)
	for _, a := range abilities {
		require.NotEqual(t, "default", a.Group)
		require.Equal(t, a.ChannelId != actual[2].Id, a.Enabled)
	}
}
