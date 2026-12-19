package handlers

import (
	"crypto/hmac"
	"crypto/sha1" // #nosec G505
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"io"
	"net/http"
	"sort"
	"strings"

	"github.com/gin-gonic/gin"
	"github.com/gitduppy/gitduppy/internal/middleware"
	"github.com/gitduppy/gitduppy/internal/models"
	"github.com/gitduppy/gitduppy/internal/services"
	"github.com/gitduppy/gitduppy/pkg/response"
	"github.com/gitduppy/gitduppy/pkg/validator"
	"github.com/google/uuid"
	"gorm.io/gorm"
)

const (
	providerGitHub    = "github"
	providerGitLab    = "gitlab"
	providerBitbucket = "bitbucket"
	providerGeneric   = "generic"
)

var errWebhookRepositoryForbidden = errors.New("webhook is not authorized for this repository")

// WebhookHandler handles webhook requests.
type WebhookHandler struct {
	webhookService *services.WebhookService
}

// NewWebhookHandler creates a new webhook handler.
func NewWebhookHandler(webhookService *services.WebhookService) *WebhookHandler {
	return &WebhookHandler{
		webhookService: webhookService,
	}
}

// authorizeWebhookAccess loads the webhook and ensures the current user owns it
// (or is an admin). On failure it writes the response and returns ok=false. A
// non-owner is given the same 404 as a missing webhook so ownership is not
// leaked.
func (h *WebhookHandler) authorizeWebhookAccess(c *gin.Context, id uuid.UUID) (*models.WebhookConfig, bool) {
	user, ok := middleware.GetCurrentUser(c)
	if !ok {
		response.Unauthorized(c, "Not authenticated")
		return nil, false
	}
	webhook, err := h.webhookService.GetWebhookByID(c, id)
	if err != nil {
		response.NotFound(c, "Webhook not found")
		return nil, false
	}
	if webhook.UserID != user.ID && !user.IsAdmin() {
		response.NotFound(c, "Webhook not found")
		return nil, false
	}
	return webhook, true
}

// authorizeRepoScope ensures the current user may scope a webhook to repoID:
// the repository must exist and be created by the user, or the user is an admin
// (same rule as repository modification). On failure it writes the response.
func (h *WebhookHandler) authorizeRepoScope(c *gin.Context, repoID *uuid.UUID) bool {
	if repoID == nil {
		return true
	}
	user, ok := middleware.GetCurrentUser(c)
	if !ok {
		response.Unauthorized(c, "Not authenticated")
		return false
	}
	var repo models.Repository
	if err := h.webhookService.DB().Select("id", "created_by").First(&repo, "id = ?", *repoID).Error; err != nil {
		response.BadRequest(c, "VALIDATION_ERROR", "repository_id does not reference an existing repository")
		return false
	}
	if !user.IsAdmin() && (repo.CreatedBy == nil || *repo.CreatedBy != user.ID) {
		response.Forbidden(c, "Only the repository owner or an admin can attach a webhook to this repository")
		return false
	}
	return true
}

// ListWebhooks handles GET /api/v1/webhooks.
func (h *WebhookHandler) ListWebhooks(c *gin.Context) {
	filter := &services.WebhookFilter{
		Page:    1,
		PerPage: 20,
	}

	if page := c.Query("page"); page != "" {
		filter.Page = validator.ParseInt(page, 1)
	}
	if perPage := c.Query("per_page"); perPage != "" {
		filter.PerPage = validator.ParseInt(perPage, 20)
	}

	isActive := c.Query("is_active")
	if isActive != "" {
		active := isActive == "true"
		filter.IsActive = &active
	}

	// Fail closed: this route is behind auth middleware, but never fall through to
	// listing every user's webhooks if no current user is present. Non-admins are
	// scoped to their own webhooks; admins see all.
	user, ok := middleware.GetCurrentUser(c)
	if !ok {
		response.Unauthorized(c, "Not authenticated")
		return
	}
	if !user.IsAdmin() {
		filter.UserID = &user.ID
	}

	webhooks, total, err := h.webhookService.ListWebhooks(c, filter)
	if err != nil {
		respondServiceError(c, err)
		return
	}

	response.SuccessWithMeta(c, webhooks, &response.Meta{
		Page:       filter.Page,
		PerPage:    filter.PerPage,
		Total:      int(total),
		TotalPages: int((total + int64(filter.PerPage) - 1) / int64(filter.PerPage)),
	})
}

// GetWebhook handles GET /api/v1/webhooks/:id.
func (h *WebhookHandler) GetWebhook(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id", "webhook")
	if !ok {
		return
	}

	webhook, ok := h.authorizeWebhookAccess(c, id)
	if !ok {
		return
	}

	response.Success(c, webhook)
}

// CreateWebhook handles POST /api/v1/webhooks.
func (h *WebhookHandler) CreateWebhook(c *gin.Context) {
	user, ok := middleware.GetCurrentUser(c)
	if !ok {
		response.Unauthorized(c, "Not authenticated")
		return
	}

	var req services.CreateWebhookRequest
	if bindErr := c.ShouldBindJSON(&req); bindErr != nil {
		response.BadRequest(c, "INVALID_REQUEST", bindErr.Error())
		return
	}

	if valErr := validator.ValidateStruct(&req); valErr != nil {
		response.BadRequest(c, "VALIDATION_ERROR", valErr.Error())
		return
	}

	if !h.authorizeRepoScope(c, req.RepositoryID) {
		return
	}

	webhook, err := h.webhookService.CreateWebhook(c, user.ID, &req)
	if err != nil {
		respondServiceError(c, err)
		return
	}

	response.Created(c, webhook)
}

// UpdateWebhook handles PUT /api/v1/webhooks/:id.
func (h *WebhookHandler) UpdateWebhook(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id", "webhook")
	if !ok {
		return
	}

	if _, ok := h.authorizeWebhookAccess(c, id); !ok {
		return
	}

	var req services.UpdateWebhookRequest
	if bindErr := c.ShouldBindJSON(&req); bindErr != nil {
		response.BadRequest(c, "INVALID_REQUEST", bindErr.Error())
		return
	}

	if valErr := validator.ValidateStruct(&req); valErr != nil {
		response.BadRequest(c, "VALIDATION_ERROR", valErr.Error())
		return
	}
	if !h.authorizeRepoScope(c, req.RepositoryID) {
		return
	}

	webhook, err := h.webhookService.UpdateWebhook(c, id, &req)
	if err != nil {
		respondServiceError(c, err)
		return
	}

	response.Success(c, webhook)
}

// DeleteWebhook handles DELETE /api/v1/webhooks/:id.
func (h *WebhookHandler) DeleteWebhook(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id", "webhook")
	if !ok {
		return
	}

	if _, ok := h.authorizeWebhookAccess(c, id); !ok {
		return
	}

	if deleteErr := h.webhookService.DeleteWebhook(c, id); deleteErr != nil {
		respondServiceError(c, deleteErr)
		return
	}

	response.SuccessWithMessage(c, "Webhook deleted", nil)
}

// GetWebhookDeliveries handles GET /api/v1/webhooks/:id/deliveries.
func (h *WebhookHandler) GetWebhookDeliveries(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id", "webhook")
	if !ok {
		return
	}

	if _, ok := h.authorizeWebhookAccess(c, id); !ok {
		return
	}

	limit := parseLimitParam(c, "limit", 50, maxPerPage)
	deliveries, delivErr := h.webhookService.GetWebhookDeliveries(c, id, limit)
	if delivErr != nil {
		respondServiceError(c, delivErr)
		return
	}

	response.Success(c, deliveries)
}

// TestWebhook handles POST /api/v1/webhooks/:id/test.
func (h *WebhookHandler) TestWebhook(c *gin.Context) {
	id, ok := parseUUIDParam(c, "id", "webhook")
	if !ok {
		return
	}

	if _, ok := h.authorizeWebhookAccess(c, id); !ok {
		return
	}

	if testErr := h.webhookService.TestWebhook(c, id); testErr != nil {
		// Deliveries run on a bounded queue; report saturation as a retryable 429.
		if errors.Is(testErr, services.ErrWebhookQueueFull) {
			c.Header("Retry-After", "30")
			response.ErrorResponse(c, http.StatusTooManyRequests, "WEBHOOK_QUEUE_FULL", testErr.Error())
			return
		}
		respondServiceError(c, testErr)
		return
	}

	response.SuccessWithMessage(c, "Test webhook queued", nil)
}

// ReceiveWebhook handles POST /api/v1/webhooks/receive.
func (h *WebhookHandler) ReceiveWebhook(c *gin.Context) {
	// Limit body to 1MB to prevent unbounded memory use.
	const maxBodySize = 1 << 20 // 1 MB
	c.Request.Body = http.MaxBytesReader(c.Writer, c.Request.Body, maxBodySize)

	// Read raw body for signature verification.
	body, err := io.ReadAll(c.Request.Body)
	if err != nil {
		response.BadRequest(c, "INVALID_REQUEST", "Failed to read request body")
		return
	}

	// Try to find matching webhook by URL or custom headers. Only a genuine
	// zero-match is a 404; a database failure is a server fault and must not be
	// disguised as not-found.
	candidates, provider, matchErr := h.findMatchingWebhook(c, body)
	if matchErr != nil {
		if errors.Is(matchErr, errNoWebhookMatch) {
			response.NotFound(c, "No matching webhook found")
			return
		}
		logServerError(c, matchErr)
		response.InternalError(c, "Failed to match webhook")
		return
	}

	// Verify the HMAC signature against each candidate (newest first) and use
	// the first whose secret verifies. Fail closed: this endpoint is
	// unauthenticated, so a webhook without a secret, or one whose stored secret
	// cannot be decrypted, must not accept deliveries — otherwise anyone could
	// trigger clone jobs for matching repositories.
	var webhook *models.WebhookConfig
	reason := "Invalid signature"
	for _, wh := range candidates {
		secret, decErr := h.webhookService.DecryptSecret(wh.Secret)
		if decErr != nil {
			reason = "Webhook secret misconfigured"
			continue
		}
		if secret == "" {
			reason = "Webhook has no secret configured; unsigned deliveries are rejected"
			continue
		}
		if h.verifySignature(c, secret, body, provider) {
			webhook = wh
			break
		}
		reason = "Invalid signature"
	}
	if webhook == nil {
		response.Unauthorized(c, reason)
		return
	}

	// Parse payload based on provider.
	_, parseErr := h.parseWebhookPayload(provider, body)
	if parseErr != nil {
		response.BadRequest(c, "INVALID_PAYLOAD", "Failed to parse webhook payload: "+parseErr.Error())
		return
	}

	// Trigger clone jobs for matching repositories.
	if triggerErr := h.triggerCloneJobs(c, webhook, body); triggerErr != nil {
		if errors.Is(triggerErr, errWebhookRepositoryForbidden) {
			response.Forbidden(c, "Webhook is not authorized for this repository")
			return
		}
		logServerError(c, triggerErr)
		response.InternalError(c, "Failed to trigger clone jobs")
		return
	}

	response.SuccessWithMessage(c, "Webhook processed successfully", nil)
}

// findMatchingWebhook finds a webhook that matches the incoming request.
func (h *WebhookHandler) findMatchingWebhook(c *gin.Context, body []byte) ([]*models.WebhookConfig, string, error) {
	if c.GetHeader("X-GitHub-Event") != "" {
		return h.matchProvider(c, providerGitHub, body, h.matchesGitHubWebhook)
	}
	if c.GetHeader("X-Gitlab-Event") != "" {
		return h.matchProvider(c, providerGitLab, body, h.matchesGitLabWebhook)
	}
	if c.GetHeader("X-Event-Key") != "" {
		return h.matchProvider(c, providerBitbucket, body, h.matchesBitbucketWebhook)
	}
	return h.matchProvider(c, providerGeneric, body, h.matchesGenericWebhook)
}

// errNoWebhookMatch distinguishes "no configured webhook matched the payload"
// from a database failure, so the receive endpoint can 404 the former and 500
// the latter instead of masking DB errors as not-found.
var errNoWebhookMatch = errors.New("no matching webhook found")

func (h *WebhookHandler) matchProvider(c *gin.Context, provider string, body []byte, matchFunc func(wh *models.WebhookConfig, c *gin.Context, body []byte) bool) ([]*models.WebhookConfig, string, error) {
	var webhooks []models.WebhookConfig
	if err := h.webhookService.DB().Where("provider = ? AND is_active = ?", provider, true).Find(&webhooks).Error; err != nil {
		return nil, "", fmt.Errorf("listing webhooks for provider %s: %w", provider, err)
	}
	var matches []*models.WebhookConfig
	for i := range webhooks {
		wh := &webhooks[i]
		if matchFunc(wh, c, body) {
			matches = append(matches, wh)
		}
	}
	sort.Slice(matches, func(i, j int) bool {
		return matches[i].CreatedAt.After(matches[j].CreatedAt)
	})
	if len(matches) == 0 {
		return nil, "", fmt.Errorf("%w for provider %s", errNoWebhookMatch, provider)
	}
	return matches, provider, nil
}

// matchesGitHubWebhook checks if the request matches a GitHub webhook.
func (h *WebhookHandler) matchesGitHubWebhook(wh *models.WebhookConfig, c *gin.Context, body []byte) bool {
	if c.GetHeader("X-GitHub-Event") == "" {
		return false
	}
	return h.matchWebhookByRepoURL(wh, body)
}

// matchesGitLabWebhook checks if the request matches a GitLab webhook.
func (h *WebhookHandler) matchesGitLabWebhook(wh *models.WebhookConfig, c *gin.Context, body []byte) bool {
	if c.GetHeader("X-Gitlab-Event") == "" {
		return false
	}
	return h.matchWebhookByRepoURL(wh, body)
}

// matchesBitbucketWebhook checks if the request matches a Bitbucket webhook.
func (h *WebhookHandler) matchesBitbucketWebhook(wh *models.WebhookConfig, _ *gin.Context, body []byte) bool {
	return h.matchWebhookByRepoURL(wh, body)
}

// matchesGenericWebhook checks if the request matches a generic webhook.
func (h *WebhookHandler) matchesGenericWebhook(wh *models.WebhookConfig, _ *gin.Context, body []byte) bool {
	return h.matchWebhookByRepoURL(wh, body)
}

// matchWebhookByRepoURL matches incoming webhook payload's repository URL
// against the webhook config's RepositoryID or URLPattern.
// If the config has neither, it is treated as a catch-all.
func (h *WebhookHandler) matchWebhookByRepoURL(wh *models.WebhookConfig, body []byte) bool {
	// If webhook is scoped to a specific repository or URL pattern, validate
	// against the payload's repository URL.
	if wh.RepositoryID != nil || wh.URLPattern != "" {
		repoURL := extractRepoURLFromPayload(body)
		if repoURL == "" {
			return false
		}

		// If RepositoryID is set, ensure the payload's repoURL corresponds to that
		// repository using exact canonical identity (substring matching would let
		// "repo" match "repo-archive").
		if wh.RepositoryID != nil {
			var repo models.Repository
			if err := h.webhookService.DB().First(&repo, wh.RepositoryID).Error; err != nil {
				return false
			}
			if normalizeRepoURL(repoURL) != normalizeRepoURL(repo.URL) {
				return false
			}
		}

		if wh.URLPattern != "" {
			if !containsFold(repoURL, wh.URLPattern) {
				return false
			}
		}
	}
	return true
}

// extractRepoURLFromPayload tries to pull the repository clone URL from a
// provider webhook JSON payload.
func extractRepoURLFromPayload(body []byte) string {
	type Link struct {
		Href string `json:"href"`
	}
	type BitbucketCloneLink struct {
		Name string `json:"name"`
		Href string `json:"href"`
	}
	var payload struct {
		Project struct {
			GitHTTPURL string `json:"git_http_url"`
			GitSSHURL  string `json:"git_ssh_url"`
			WebURL     string `json:"web_url"`
			URL        string `json:"url"`
		} `json:"project"`
		Repository struct {
			CloneURL   string `json:"clone_url"`
			HTMLURL    string `json:"html_url"`
			URL        string `json:"url"`
			CloneURLBB string `json:"cloneUrl"` // Bitbucket Server
			Links      struct {
				Clone []BitbucketCloneLink `json:"clone"`
				HTML  Link                 `json:"html"`
				Self  Link                 `json:"self"`
			} `json:"links"`
		} `json:"repository"`
	}
	if err := json.Unmarshal(body, &payload); err != nil {
		return ""
	}

	// 1. Try GitLab project fields
	if payload.Project.GitHTTPURL != "" {
		return payload.Project.GitHTTPURL
	}
	if payload.Project.GitSSHURL != "" {
		return payload.Project.GitSSHURL
	}
	if payload.Project.WebURL != "" {
		return payload.Project.WebURL
	}
	if payload.Project.URL != "" {
		return payload.Project.URL
	}

	// 2. Try Bitbucket links metadata
	for _, cloneLink := range payload.Repository.Links.Clone {
		if cloneLink.Href != "" {
			return cloneLink.Href
		}
	}
	if payload.Repository.Links.HTML.Href != "" {
		return payload.Repository.Links.HTML.Href
	}
	if payload.Repository.Links.Self.Href != "" {
		return payload.Repository.Links.Self.Href
	}
	if payload.Repository.CloneURLBB != "" {
		return payload.Repository.CloneURLBB
	}

	// 3. Fall back to standard repository fields
	if payload.Repository.CloneURL != "" {
		return payload.Repository.CloneURL
	}
	if payload.Repository.HTMLURL != "" {
		return payload.Repository.HTMLURL
	}
	return payload.Repository.URL
}

// normalizeRepoURL reduces a git URL to a canonical lowercase host/path form
// (scheme, ssh user, ".git" suffix and trailing slash removed) so two URLs that
// refer to the same repository compare equal regardless of transport.
func normalizeRepoURL(raw string) string {
	s := strings.ToLower(strings.TrimSpace(raw))
	s = strings.TrimSuffix(s, ".git")
	switch {
	case strings.HasPrefix(s, "git@"):
		s = strings.TrimPrefix(s, "git@")
		s = strings.Replace(s, ":", "/", 1)
	default:
		if i := strings.Index(s, "://"); i >= 0 {
			s = s[i+3:]
		}
	}
	return strings.TrimSuffix(s, "/")
}

// containsFold is a case-insensitive strings.Contains.
func containsFold(s, substr string) bool {
	if len(substr) == 0 {
		return true
	}
	return containsFoldSimple(s, substr)
}

func containsFoldSimple(s, substr string) bool {
	for i := 0; i <= len(s)-len(substr); i++ {
		if equalFold(s[i:i+len(substr)], substr) {
			return true
		}
	}
	return false
}

func equalFold(a, b string) bool {
	for i := 0; i < len(a); i++ {
		ca, cb := a[i], b[i]
		if ca >= 'A' && ca <= 'Z' {
			ca += 'a' - 'A'
		}
		if cb >= 'A' && cb <= 'Z' {
			cb += 'a' - 'A'
		}
		if ca != cb {
			return false
		}
	}
	return true
}

// verifySignature verifies the HMAC signature of the webhook.
func (h *WebhookHandler) verifySignature(c *gin.Context, secret string, body []byte, provider string) bool {
	var signature string
	var hashFunc func() hash.Hash

	switch provider {
	case providerGitHub:
		// Use TrimPrefix (not a fixed [7:] slice) so a short/garbage header
		// value cannot panic with a slice-bounds error.
		if sig := c.GetHeader("X-Hub-Signature-256"); sig != "" {
			hashFunc = sha256.New
			signature = strings.TrimPrefix(sig, "sha256=")
		} else {
			hashFunc = sha1.New
			signature = strings.TrimPrefix(c.GetHeader("X-Hub-Signature"), "sha1=")
		}
	case providerGitLab:
		// GitLab uses simple token comparison, not HMAC
		return hmac.Equal([]byte(c.GetHeader("X-Gitlab-Token")), []byte(secret))
	case providerBitbucket:
		hashFunc = sha256.New
		signature = strings.TrimPrefix(c.GetHeader("X-Hub-Signature"), "sha256=")
	default:
		// Generic - assume SHA256
		signature = c.GetHeader("X-Signature")
		hashFunc = sha256.New
	}

	if signature == "" {
		return false
	}

	// Verify HMAC using a constant-time comparison to avoid leaking the
	// expected signature byte-by-byte via response timing.
	mac := hmac.New(hashFunc, []byte(secret))
	mac.Write(body)
	expectedMAC := hex.EncodeToString(mac.Sum(nil))

	return hmac.Equal([]byte(expectedMAC), []byte(signature))
}

// parseWebhookPayload parses the webhook payload based on provider.
func (h *WebhookHandler) parseWebhookPayload(_ string, body []byte) (map[string]any, error) {
	var payload map[string]any
	if err := json.Unmarshal(body, &payload); err != nil {
		return nil, err
	}
	return payload, nil
}

// triggerCloneJobs triggers clone jobs for repositories matching the webhook.
func (h *WebhookHandler) triggerCloneJobs(c *gin.Context, webhook *models.WebhookConfig, body []byte) error {
	repoURL := extractRepoURLFromPayload(body)
	if repoURL == "" {
		return fmt.Errorf("missing repository URL in payload")
	}

	if webhook.RepositoryID == nil && webhook.URLPattern == "" {
		return nil
	}

	// A stored signature secret is not proof the owner still has access.
	db := h.webhookService.DB().WithContext(c)
	var owner models.User
	if err := db.Select("id", "role", "is_active").First(&owner, "id = ?", webhook.UserID).Error; err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return errWebhookRepositoryForbidden
		}
		return err
	}
	if !owner.IsActive {
		return errWebhookRepositoryForbidden
	}

	if webhook.RepositoryID != nil {
		var repo models.Repository
		if err := db.Select("id", "created_by").First(&repo, "id = ?", *webhook.RepositoryID).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return errWebhookRepositoryForbidden
			}
			return err
		}
		if !webhook.AuthorizesRepository(&owner, &repo) {
			return errWebhookRepositoryForbidden
		}
		_, err := h.webhookService.CloneService().CreateCloneJob(c, repo.ID, "webhook")
		return err
	}

	// A payload URL can differ from the stored clone URL (for example
	// html_url). Resolve the repository by its canonical identity.
	query := db.Select("id", "url", "created_by")
	if !owner.IsAdmin() {
		query = query.Where("created_by = ?", owner.ID)
	}
	var repos []models.Repository
	if err := query.Find(&repos).Error; err != nil {
		return err
	}
	target := normalizeRepoURL(repoURL)
	for i := range repos {
		if normalizeRepoURL(repos[i].URL) == target && webhook.AuthorizesRepository(&owner, &repos[i]) {
			_, err := h.webhookService.CloneService().CreateCloneJob(c, repos[i].ID, "webhook")
			return err
		}
	}
	return errWebhookRepositoryForbidden
}
