package services

import (
	"context"
	"encoding/json"
	"fmt"
	"net/url"
	"time"

	"github.com/gitduppy/gitduppy/internal/config"
	"github.com/gitduppy/gitduppy/internal/database"
	"github.com/gitduppy/gitduppy/internal/models"
	"github.com/google/uuid"
	"go.uber.org/zap"
	"gopkg.in/yaml.v3"
	"gorm.io/gorm"
)

// BackupService handles backup and export functionality.
type BackupService struct {
	db     *gorm.DB
	config *config.Config
	logger *zap.Logger
}

// NewBackupService creates a new backup service.
func NewBackupService(cfg *config.Config) *BackupService {
	return &BackupService{
		db:     database.GetDB(),
		config: cfg,
		logger: zap.L().Named("backup-service"),
	}
}

// ExportFormat represents the export format.
type ExportFormat string

const (
	JSONFormat ExportFormat = "json"
	YAMLFormat ExportFormat = "yaml"
)

// ExportData exports configuration data.
func (s *BackupService) ExportData(_ context.Context, format ExportFormat) ([]byte, error) {
	// Export repositories
	var repos []models.Repository
	if err := s.db.Find(&repos).Error; err != nil {
		return nil, err
	}

	// Export tags
	var tags []models.Tag
	if err := s.db.Find(&tags).Error; err != nil {
		return nil, err
	}

	// Export webhooks
	var webhooks []models.WebhookConfig
	if err := s.db.Find(&webhooks).Error; err != nil {
		return nil, err
	}

	return marshalExport(repos, tags, webhooks, format, time.Now().UTC())
}

// The export* types are the allowlist of fields a configuration export may
// contain. Anything not listed (stored credentials, webhook secrets, storage
// paths, runtime state) is left out, so a new model field is never exported by
// accident.
type exportRepository struct {
	ID                   uuid.UUID `json:"id"`
	Name                 string    `json:"name"`
	URL                  string    `json:"url"`
	Branch               string    `json:"branch"`
	AuthType             string    `json:"auth_type"`
	IsBare               bool      `json:"is_bare"`
	LFSEnabled           bool      `json:"lfs_enabled"`
	MirrorIssues         bool      `json:"mirror_issues"`
	MirrorPullRequests   bool      `json:"mirror_pull_requests"`
	MirrorReleases       bool      `json:"mirror_releases"`
	MirrorWiki           bool      `json:"mirror_wiki"`
	IsActive             bool      `json:"is_active"`
	CloneIntervalMinutes int       `json:"clone_interval_minutes"`
	RetentionDays        int       `json:"retention_days"`
	MaxRetries           int       `json:"max_retries"`
	Description          *string   `json:"description,omitempty"`
}

type exportTag struct {
	ID    uuid.UUID `json:"id"`
	Name  string    `json:"name"`
	Color string    `json:"color"`
}

type exportWebhook struct {
	ID             uuid.UUID  `json:"id"`
	RepositoryID   *uuid.UUID `json:"repository_id,omitempty"`
	Name           string     `json:"name"`
	URL            string     `json:"url"`
	Events         []string   `json:"events"`
	IsActive       bool       `json:"is_active"`
	RetryCount     int        `json:"retry_count"`
	TimeoutSeconds int        `json:"timeout_seconds"`
	Provider       string     `json:"provider"`
	URLPattern     string     `json:"url_pattern"`
}

// webhookURLOrigin reduces a webhook delivery URL to scheme://host. Providers
// such as Slack and Discord put the secret in the path, so the path and query
// are credentials and cannot be exported.
func webhookURLOrigin(raw string) string {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return ""
	}
	return u.Scheme + "://" + u.Host
}

// marshalExport serializes the allowlisted view of the given records. YAML is
// produced from the JSON document, never from the structs: yaml.v3 ignores json
// tags and MarshalJSON, so marshalling models directly would emit fields that
// are hidden from JSON.
func marshalExport(repos []models.Repository, tags []models.Tag, webhooks []models.WebhookConfig, format ExportFormat, now time.Time) ([]byte, error) {
	if format != JSONFormat && format != YAMLFormat {
		return nil, fmt.Errorf("unsupported export format: %s", format)
	}

	outRepos := make([]exportRepository, 0, len(repos))
	for i := range repos {
		r := &repos[i]
		outRepos = append(outRepos, exportRepository{
			ID: r.ID, Name: r.Name, URL: models.RedactURLCredentials(r.URL), Branch: r.Branch,
			AuthType: r.AuthType, IsBare: r.IsBare, LFSEnabled: r.LFSEnabled,
			MirrorIssues: r.MirrorIssues, MirrorPullRequests: r.MirrorPullRequests,
			MirrorReleases: r.MirrorReleases, MirrorWiki: r.MirrorWiki, IsActive: r.IsActive,
			CloneIntervalMinutes: r.CloneIntervalMinutes, RetentionDays: r.RetentionDays,
			MaxRetries: r.MaxRetries, Description: r.Description,
		})
	}
	outTags := make([]exportTag, 0, len(tags))
	for i := range tags {
		outTags = append(outTags, exportTag{ID: tags[i].ID, Name: tags[i].Name, Color: tags[i].Color})
	}
	outWebhooks := make([]exportWebhook, 0, len(webhooks))
	for i := range webhooks {
		w := &webhooks[i]
		outWebhooks = append(outWebhooks, exportWebhook{
			ID: w.ID, RepositoryID: w.RepositoryID, Name: w.Name, URL: webhookURLOrigin(w.URL),
			Events: w.Events, IsActive: w.IsActive, RetryCount: w.RetryCount,
			TimeoutSeconds: w.TimeoutSeconds, Provider: w.Provider, URLPattern: w.URLPattern,
		})
	}

	data, err := json.MarshalIndent(map[string]any{
		"repositories": outRepos,
		"tags":         outTags,
		"webhooks":     outWebhooks,
		"exported_at":  now.Format(time.RFC3339),
	}, "", "  ")
	if err != nil || format == JSONFormat {
		return data, err
	}
	var doc any
	if err := yaml.Unmarshal(data, &doc); err != nil { // JSON is valid YAML
		return nil, err
	}
	return yaml.Marshal(doc)
}

// ImportData imports configuration data. Configuration import is not yet
// implemented; rather than silently reporting success for a no-op, it returns
// ErrNotImplemented so callers surface an honest error.
func (s *BackupService) ImportData(_ context.Context, _ []byte, _ ExportFormat) error {
	return fmt.Errorf("%w: configuration import is not implemented", ErrNotImplemented)
}

// DatabaseBackup creates a database backup file. A real implementation would
// shell out to pg_dump (or similar) for PostgreSQL; that is not yet done, so it
// returns ErrNotImplemented rather than creating an empty placeholder file that
// would misrepresent a backup as having succeeded.
func (s *BackupService) DatabaseBackup(_ context.Context) (string, error) {
	return "", fmt.Errorf("%w: database backup is not implemented", ErrNotImplemented)
}
