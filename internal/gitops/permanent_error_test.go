package gitops

import (
	"errors"
	"fmt"
	"testing"
	"time"

	"github.com/go-git/go-git/v5/plumbing/transport"

	"github.com/gitduppy/gitduppy/internal/models"
)

func TestIsPermanentCloneError(t *testing.T) {
	tests := []struct {
		name string
		err  error
		want bool
	}{
		{"nil", nil, false},
		{"repo not found wrapped", fmt.Errorf("fetch failed: %w", transport.ErrRepositoryNotFound), true},
		{"auth required double wrapped", fmt.Errorf("git operation: %w", fmt.Errorf("fetch failed: %w", transport.ErrAuthenticationRequired)), true},
		{"authorization failed", transport.ErrAuthorizationFailed, true},
		{"transient", errors.New("connection reset by peer"), false},
		{"message only, not wrapped", fmt.Errorf("fetch failed: %v", transport.ErrRepositoryNotFound), false},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			if got := isPermanentCloneError(tt.err); got != tt.want {
				t.Errorf("isPermanentCloneError(%v) = %v, want %v", tt.err, got, tt.want)
			}
		})
	}
}

func TestInPermanentBackoff(t *testing.T) {
	now := time.Now()
	at := func(d time.Duration) *time.Time { v := now.Add(d); return &v }
	tests := []struct {
		name string
		repo models.Repository
		want bool
	}{
		{"never failed", models.Repository{UpdatedAt: now}, false},
		{"transient backoff", models.Repository{RetryCount: 1, UpdatedAt: now, NextRetryAt: at(2 * time.Minute)}, false},
		{"permanent backoff", models.Repository{RetryCount: 3, UpdatedAt: now, NextRetryAt: at(24 * time.Hour)}, true},
	}
	for _, tt := range tests {
		if got := inPermanentBackoff(tt.repo); got != tt.want {
			t.Errorf("%s: got %v, want %v", tt.name, got, tt.want)
		}
	}
}
