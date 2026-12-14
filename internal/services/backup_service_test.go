package services

import (
	"strings"
	"testing"
	"time"

	"github.com/gitduppy/gitduppy/internal/models"
	"github.com/google/uuid"
)

// The export must never carry stored credentials, webhook secrets or
// credential-bearing URLs, in either format. YAML is the regression case: it
// used to be marshalled straight from the models, bypassing their json tags.
func TestMarshalExportOmitsSecrets(t *testing.T) {
	repos := []models.Repository{{
		ID:                   uuid.New(),
		Name:                 "repo-one",
		URL:                  "https://alice:REPOTOKEN@git.example.com/org/repo.git",
		EncryptedCredentials: "ENCRYPTEDBLOB",
		StoragePath:          "/app/storage/repos/STORAGEPATH",
	}}
	tags := []models.Tag{{ID: uuid.New(), Name: "tag-one", Color: "#123456"}}
	webhooks := []models.WebhookConfig{{
		ID:     uuid.New(),
		Name:   "hook-one",
		URL:    "https://hooks.example.com/services/PATHTOKEN?key=QUERYTOKEN",
		Secret: "HOOKSECRET",
		Events: []string{"clone.failed"},
	}}

	for _, format := range []ExportFormat{JSONFormat, YAMLFormat} {
		data, err := marshalExport(repos, tags, webhooks, format, time.Unix(0, 0).UTC())
		if err != nil {
			t.Fatalf("%s: %v", format, err)
		}
		out := string(data)
		for _, secret := range []string{"REPOTOKEN", "alice", "ENCRYPTEDBLOB", "STORAGEPATH", "PATHTOKEN", "QUERYTOKEN", "HOOKSECRET"} {
			if strings.Contains(out, secret) {
				t.Errorf("%s export leaks %q:\n%s", format, secret, out)
			}
		}
		for _, want := range []string{"repo-one", "https://git.example.com/org/repo.git", "tag-one", "hook-one", "https://hooks.example.com", "clone.failed", "1970-01-01T00:00:00Z"} {
			if !strings.Contains(out, want) {
				t.Errorf("%s export is missing %q:\n%s", format, want, out)
			}
		}
	}

	if _, err := marshalExport(nil, nil, nil, "xml", time.Now()); err == nil {
		t.Error("unsupported format: want error")
	}
}
