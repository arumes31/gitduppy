package gitops

import (
	"os"
	"strings"
	"testing"

	"github.com/google/uuid"
	"gorm.io/driver/postgres"
	"gorm.io/gorm"

	"github.com/gitduppy/gitduppy/internal/database/migrations"
	"github.com/gitduppy/gitduppy/internal/models"
)

// Regression: a legacy tag stored with the zero UUID made every topic sync that
// touched it fail with fk_repository_tags_tag (BeforeCreate re-keyed it in the
// association save). Migration 0004 re-keys it; syncs must then succeed.
// Needs a scratch Postgres: GITDUPPY_TEST_DSN=postgres://...
func TestSyncTopicTagsAfterZeroUUIDRekey(t *testing.T) {
	dsn := os.Getenv("GITDUPPY_TEST_DSN")
	if dsn == "" {
		t.Skip("GITDUPPY_TEST_DSN not set")
	}
	db, err := gorm.Open(postgres.Open(dsn), &gorm.Config{})
	if err != nil {
		t.Fatal(err)
	}
	sqlDB, _ := db.DB()
	t.Cleanup(func() { _ = sqlDB.Close() })
	if err := db.SetupJoinTable(&models.Repository{}, "Tags", &models.RepositoryTag{}); err != nil {
		t.Fatal(err)
	}
	if err := db.SetupJoinTable(&models.Tag{}, "Repositories", &models.RepositoryTag{}); err != nil {
		t.Fatal(err)
	}
	if err := db.AutoMigrate(&models.User{}, &models.Repository{}, &models.Tag{}, &models.RepositoryTag{}); err != nil {
		t.Fatal(err)
	}
	repo := models.Repository{ID: uuid.New(), Name: "r", URL: "https://github.com/a/r", StoragePath: "/x/" + uuid.NewString()}
	if err := db.Create(&repo).Error; err != nil {
		t.Fatal(err)
	}
	legacy := "legacy-" + uuid.NewString()[:8]
	if err := db.Exec("INSERT INTO tags (id, name, color) VALUES (?, ?, '#000000')", uuid.Nil, legacy).Error; err != nil {
		t.Fatal(err)
	}
	if err := db.Exec("INSERT INTO repository_tags (id, repository_id, tag_id, created_at) VALUES (?, ?, ?, '2020-01-01Z')", uuid.New(), repo.ID, uuid.Nil).Error; err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		db.Exec("DELETE FROM repository_tags WHERE repository_id = ?", repo.ID)
		db.Exec("DELETE FROM tags WHERE name = ?", legacy)
		db.Delete(&repo)
	})

	sql, err := migrations.FS.ReadFile("0004_rekey_zero_uuid_tags.sql")
	if err != nil {
		t.Fatal(err)
	}
	_, body, _ := strings.Cut(string(sql), "-- +goose StatementBegin")
	body, _, _ = strings.Cut(body, "-- +goose StatementEnd")
	if err := db.Exec(body).Error; err != nil {
		t.Fatalf("migration 0004: %v", err)
	}
	var moved int64
	db.Raw(`SELECT count(*) FROM repository_tags rt JOIN tags t ON t.id = rt.tag_id
		WHERE rt.repository_id = ? AND t.name = ? AND t.id <> ? AND rt.created_at = '2020-01-01Z'`, repo.ID, legacy, uuid.Nil).Scan(&moved)
	if moved != 1 {
		t.Fatalf("legacy link not moved to the re-keyed tag (got %d)", moved)
	}

	topics := []string{legacy, "new-" + uuid.NewString()[:8]}
	for i := range 2 {
		if err := syncTopicTags(db, repo, topics, true); err != nil {
			t.Fatalf("sync %d: %v", i, err)
		}
	}
	var n int64
	db.Model(&models.RepositoryTag{}).Where("repository_id = ?", repo.ID).Count(&n)
	if n != int64(len(topics)) {
		t.Fatalf("want %d tag links, got %d", len(topics), n)
	}
}
