package models

import (
	"testing"

	"github.com/google/uuid"
	"gorm.io/gorm"
)

func TestWebhookAuthorizesRepository(t *testing.T) {
	ownerID, otherID, repoID, otherRepo := uuid.New(), uuid.New(), uuid.New(), uuid.New()
	owner := &User{ID: ownerID, Role: "user", IsActive: true}
	inactive := &User{ID: ownerID, Role: "admin"}
	admin := &User{ID: ownerID, Role: "admin", IsActive: true}
	repo := &Repository{ID: repoID, CreatedBy: &ownerID}
	other := &Repository{ID: otherRepo, CreatedBy: &otherID}
	orphan := &Repository{ID: otherRepo}
	deleted := &Repository{ID: repoID, CreatedBy: &ownerID, DeletedAt: gorm.DeletedAt{Valid: true}}
	scoped := WebhookConfig{UserID: ownerID, RepositoryID: &repoID, IsActive: true}
	unscoped := WebhookConfig{UserID: ownerID, IsActive: true}
	disabled := WebhookConfig{UserID: ownerID, IsActive: false}
	cases := []struct {
		name string
		hook WebhookConfig
		who  *User
		repo *Repository
		want bool
	}{
		{"owner scoped", scoped, owner, repo, true},
		{"owner unscoped", unscoped, owner, repo, true},
		{"different repo scoped even for admin", scoped, admin, other, false},
		{"different owner user", unscoped, owner, other, false},
		{"admin instance wide", unscoped, admin, other, true},
		{"inactive admin", unscoped, inactive, repo, false},
		{"missing owner", unscoped, nil, repo, false},
		{"mismatched subscription owner", unscoped, &User{ID: otherID, Role: "admin", IsActive: true}, repo, false},
		{"ownerless repository", unscoped, owner, orphan, false},
		{"deleted repository", unscoped, admin, deleted, false},
		{"disabled hook", disabled, admin, repo, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.hook.AuthorizesRepository(tc.who, tc.repo); got != tc.want {
				t.Fatalf("authorization = %v, want %v", got, tc.want)
			}
		})
	}
}
