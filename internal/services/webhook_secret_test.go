package services

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/gitduppy/gitduppy/internal/models"
	"github.com/gitduppy/gitduppy/pkg/crypto"
	"github.com/google/uuid"
)

func TestWebhookSecretEncryptRoundTrip(t *testing.T) {
	enc, err := crypto.NewEncryptionService(strings.Repeat("k", 32))
	if err != nil {
		t.Fatalf("new encryption service: %v", err)
	}
	// db is nil here on purpose: encrypt/decrypt secret helpers must not touch it.
	s := &WebhookService{encryption: enc}

	const secret = "super-secret-hmac-key"
	stored, err := s.encryptSecret(secret)
	if err != nil {
		t.Fatal(err)
	}
	if stored == secret {
		t.Fatal("secret should not be stored in plaintext")
	}
	if !strings.HasPrefix(stored, encSecretPrefix) {
		t.Fatalf("stored secret should carry the %q prefix, got %q", encSecretPrefix, stored)
	}
	got, err := s.decryptSecret(stored)
	if err != nil {
		t.Fatalf("decryptSecret: %v", err)
	}
	if got != secret {
		t.Errorf("decryptSecret round-trip = %q, want %q", got, secret)
	}
}

func TestWebhookSecretUndecryptableFails(t *testing.T) {
	enc, _ := crypto.NewEncryptionService(strings.Repeat("k", 32))
	s := &WebhookService{encryption: enc}

	// A prefixed value that is not valid ciphertext must error rather than return
	// the raw ciphertext as if it were the secret.
	if got, err := s.decryptSecret(encSecretPrefix + "not-real-ciphertext"); err == nil {
		t.Errorf("expected error for undecryptable secret, got %q", got)
	}
}

func TestWebhookSecretLegacyPlaintext(t *testing.T) {
	enc, _ := crypto.NewEncryptionService(strings.Repeat("k", 32))
	s := &WebhookService{encryption: enc}

	// A legacy value without the prefix must be returned unchanged.
	const legacy = "legacy-plaintext-secret"
	got, err := s.decryptSecret(legacy)
	if err != nil {
		t.Fatalf("legacy plaintext should not error: %v", err)
	}
	if got != legacy {
		t.Errorf("legacy plaintext should pass through, got %q", got)
	}
}

func TestWebhookSecretEmptyStaysEmpty(t *testing.T) {
	enc, _ := crypto.NewEncryptionService(strings.Repeat("k", 32))
	s := &WebhookService{encryption: enc}
	if got, err := s.encryptSecret(""); got != "" || err != nil {
		t.Errorf("empty secret should stay empty without error: %v", err)
	}
}

func TestWebhookSecretMissingEncryptionStopsBeforeWrite(t *testing.T) {
	// No database: a new nonempty secret must fail before touching storage.
	s := &WebhookService{}
	secret := uuid.NewString()
	if result, err := s.CreateWebhook(t.Context(), uuid.New(), &CreateWebhookRequest{Secret: secret}); result != nil || err == nil {
		t.Fatal("create must refuse a new plaintext secret")
	}
	replacement := secret
	if result, err := s.UpdateWebhook(t.Context(), uuid.New(), &UpdateWebhookRequest{Secret: &replacement}); result != nil || err == nil {
		t.Fatal("update must refuse a new plaintext secret")
	}
}

func TestAttemptDeliveryBlocksPrivateTargetsByDefault(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	wh := models.WebhookConfig{ID: uuid.New(), URL: srv.URL, TimeoutSeconds: 5}

	s := NewWebhookService(nil, nil)
	t.Cleanup(s.Stop)
	if _, _, ok := s.attemptDelivery(t.Context(), wh, "test", []byte(`{}`), 1); ok {
		t.Fatal("delivery to a loopback address must be blocked by default")
	}

	s.SetAllowPrivateTargets(true)
	if status, detail, ok := s.attemptDelivery(t.Context(), wh, "test", []byte(`{}`), 1); !ok {
		t.Fatalf("delivery should succeed when private targets are allowed: %d %s", status, detail)
	}
}
