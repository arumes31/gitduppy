package gitops

import (
	"errors"
	"fmt"
	"testing"

	"github.com/go-git/go-git/v5/plumbing/transport"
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
