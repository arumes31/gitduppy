package main

import (
	"context"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"html/template"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"

	"github.com/gin-contrib/gzip"
	"github.com/gin-gonic/gin"
	"github.com/gin-gonic/gin/render"
	"github.com/gitduppy/gitduppy/internal/config"
	"github.com/gitduppy/gitduppy/internal/database"
	"github.com/gitduppy/gitduppy/internal/gitops"
	"github.com/gitduppy/gitduppy/internal/handlers"
	"github.com/gitduppy/gitduppy/internal/middleware"
	"github.com/gitduppy/gitduppy/internal/models"
	"github.com/gitduppy/gitduppy/internal/services"
	"github.com/gitduppy/gitduppy/pkg/crypto"
	"github.com/gitduppy/gitduppy/pkg/validator"
	"github.com/google/uuid"
	"go.uber.org/zap"
	"golang.org/x/crypto/bcrypt"
	"gorm.io/gorm"
)

var (
	Version   = "dev"
	BuildTime = "unknown"
)

func main() {
	log.Printf("Starting gitduppy %s (built: %s)", Version, BuildTime)

	// Load configuration first so we can build the logger from cfg.Logging.
	cfg, err := config.Load()
	if err != nil {
		log.Fatalf("Failed to load configuration: %v", err)
	}

	// Build the global zap logger from config BEFORE any component is
	// constructed: workers/services capture zap.L().Named(...) at construction
	// time, and without ReplaceGlobals the default global is a no-op.
	zapCfg := zap.NewProductionConfig()
	switch strings.ToLower(cfg.Logging.Level) {
	case "debug":
		zapCfg.Level = zap.NewAtomicLevelAt(zap.DebugLevel)
	case "info":
		zapCfg.Level = zap.NewAtomicLevelAt(zap.InfoLevel)
	case "warn", "warning":
		zapCfg.Level = zap.NewAtomicLevelAt(zap.WarnLevel)
	case "error":
		zapCfg.Level = zap.NewAtomicLevelAt(zap.ErrorLevel)
	}
	if strings.EqualFold(cfg.Logging.Format, "console") {
		zapCfg.Encoding = "console"
	}
	if cfg.Logging.Output == "file" && cfg.Logging.FilePath != "" {
		zapCfg.OutputPaths = []string{cfg.Logging.FilePath}
		zapCfg.ErrorOutputPaths = []string{cfg.Logging.FilePath}
	}
	zapLogger, err := zapCfg.Build()
	if err != nil {
		log.Fatalf("Failed to initialize logger: %v", err)
	}
	defer func() { _ = zapLogger.Sync() }()
	zap.ReplaceGlobals(zapLogger)
	// Route the standard library's log package (used for startup/shutdown lines
	// and any dependency that logs via std log) through the configured zap sink so
	// all output shares one format, level, and destination.
	zap.RedirectStdLog(zapLogger)

	// Surface config problems found during Load (deprecated or unknown keys);
	// they are not fatal, but a mistyped key would otherwise be silently ignored.
	// Written to stderr directly so they are visible at every logging.level.
	for _, w := range cfg.Warnings {
		fmt.Fprintln(os.Stderr, "WARNING: configuration: "+w)
	}

	// Install the password policy (security.password_*) used by every code path
	// that sets a password.
	validator.SetPasswordPolicy(validator.PasswordPolicy{
		MinLength:        cfg.Security.PasswordMinLength,
		RequireUppercase: cfg.Security.PasswordRequireUppercase,
		RequireLowercase: cfg.Security.PasswordRequireLowercase,
		RequireNumbers:   cfg.Security.PasswordRequireNumbers,
		RequireSpecial:   cfg.Security.PasswordRequireSpecial,
	})

	// Normalize the storage base to an absolute path. It is baked into every
	// repository's StoragePath and resolved directly by browse/clone/cleanup; a
	// relative base would break the moment the process working directory differs.
	if abs, absErr := filepath.Abs(cfg.Storage.BasePath); absErr != nil {
		log.Fatalf("Failed to resolve storage base path %q: %v", cfg.Storage.BasePath, absErr)
	} else if abs != cfg.Storage.BasePath {
		log.Printf("Resolved storage base path %q -> %q", cfg.Storage.BasePath, abs)
		cfg.Storage.BasePath = abs
	}

	// Connect to database
	if err := database.Connect(&cfg.Database); err != nil {
		log.Fatalf("Failed to connect to database: %v", err)
	}
	defer database.Close()

	// Run migrations
	if err := database.AutoMigrate(); err != nil {
		log.Fatalf("Failed to run migrations: %v", err)
	}

	// Apply the goose SQL migrations (constraints, indexes, data fixes) after
	// AutoMigrate has provisioned the base tables. Fail loudly: a half-applied
	// schema must stop the boot rather than run with missing integrity guarantees.
	if err := database.RunSQLMigrations(); err != nil {
		log.Fatalf("Failed to apply SQL migrations: %v", err)
	}

	// Normalize legacy repository storage paths to the current canonical form so
	// upgrades from builds that stored base-relative paths keep resolving on disk.
	if err := database.MigrateStoragePaths(cfg.Storage.BasePath); err != nil {
		log.Fatalf("Failed to migrate repository storage paths: %v", err)
	}

	// Create default admin user if none exists
	if err := createDefaultAdmin(); err != nil {
		log.Fatalf("Failed to create default admin user: %v", err)
	}

	// Refuse well-known placeholder or trivially weak master keys: anyone with a
	// DB dump or backup could otherwise decrypt every stored credential.
	if keyErr := config.CheckMasterKey(cfg.Security.MasterKey); keyErr != nil {
		if !cfg.Security.AllowInsecureMasterKey {
			log.Fatalf("Insecure security.master_key: %v. Generate one with `openssl rand -hex 32`. "+
				"Existing deployments that already encrypted credentials with this key can set "+
				"GITMIRRORS_SECURITY_ALLOW_INSECURE_MASTER_KEY=true to start while they migrate.", keyErr)
		}
		log.Printf("WARNING: insecure security.master_key (%v) accepted because allow_insecure_master_key is set; "+
			"stored credentials are not protected. Rotate the key and re-enter repository credentials.", keyErr)
	}

	// Initialize encryption service
	encryptionService, err := crypto.NewEncryptionService(cfg.Security.MasterKey)
	if err != nil {
		log.Fatalf("Failed to initialize encryption service: %v", err)
	}

	// Initialize services. auditService is created before authService so login
	// security events (e.g. account lockout) can be recorded from the auth layer.
	auditService := services.NewAuditService()
	authService := services.NewAuthService(cfg.Security.SessionDuration, auditService)
	userService := services.NewUserService()
	repoService := services.NewRepositoryService(encryptionService, cfg.Storage.BasePath)
	// Best-effort and bounded so a slow database cannot stall startup.
	scanCtx, cancelScan := context.WithTimeout(context.Background(), 15*time.Second)
	repoService.WarnEmbeddedURLCredentials(scanCtx)
	cancelScan()
	cloneService := services.NewCloneService()
	apiKeyService := services.NewAPIKeyService()
	webhookService := services.NewWebhookService(cloneService, encryptionService)
	webhookService.SetAllowPrivateTargets(cfg.Security.AllowPrivateNetworkTargets)
	// Deferred first so it runs last: cancels in-flight webhook deliveries after
	// the clone worker (which emits events) has stopped.
	defer webhookService.Stop()
	tagService := services.NewTagService()
	dashboardService := services.NewDashboardService(cfg.Storage.BasePath)

	configService := services.NewConfigService(cfg, database.GetDB(), encryptionService)
	oauthService := services.NewOAuthService(configService)
	// Enable "mirror all my GitHub repos" on OAuth login.
	oauthService.SetRepositoryService(repoService)

	backupService := services.NewBackupService(cfg)
	emailService := services.NewEmailService(cfg)
	healthService := services.NewHealthService()

	// Initialize git operations
	gitOps := gitops.NewGitOperations(cfg.Storage.BasePath)

	// Initialize worker
	workerConfig := gitops.DefaultWorkerConfig()
	workerConfig.MaxConcurrent = cfg.Worker.MaxConcurrent
	workerConfig.CloneTimeout = cfg.Worker.CloneTimeout
	workerConfig.RetryMaxAttempts = cfg.Worker.RetryMaxAttempts
	workerConfig.RetryBaseDelay = cfg.Worker.RetryBaseDelay
	workerConfig.DedupeEnabled = cfg.Storage.DedupeEnabled
	workerConfig.AllowLoopbackTargets = cfg.Security.AllowPrivateNetworkTargets

	cloneWorker := gitops.NewCloneWorker(workerConfig, gitOps, encryptionService)
	cloneWorker.SetNotificationServices(webhookService, emailService)
	// Dispatch newly created clone jobs straight to the worker pool.
	cloneService.SetEnqueuer(cloneWorker)
	cloneWorker.Start()
	defer cloneWorker.Stop()

	// Initialize scheduler
	scheduler := gitops.NewScheduler(cloneWorker)
	scheduler.Start()
	defer scheduler.Stop()

	// Refresh repository/storage Prometheus gauges on a schedule so scrapes see
	// current values regardless of dashboard traffic.
	if cfg.Monitoring.MetricsEnabled {
		stopMetrics := dashboardService.StartMetricsCollector(30 * time.Second)
		defer stopMetrics()
	}

	// Initialize cleanup worker
	cleanupConfig := gitops.DefaultCleanupConfig()
	cleanupConfig.BasePath = cfg.Storage.BasePath
	// Audit logs are security records with their own retention
	// (logging.audit_retention_days, default 90; 0 keeps them forever).
	cleanupConfig.AuditRetention = time.Duration(cfg.Logging.AuditRetentionDays) * 24 * time.Hour
	cleanupWorker := gitops.NewCleanupWorker(cleanupConfig)
	cleanupWorker.Start()
	defer cleanupWorker.Stop()

	// Only honor forwarded headers (X-Forwarded-Proto for the Secure cookie flag)
	// when trusted proxies are configured; otherwise a direct client could spoof them.
	handlers.SetTrustProxyHeaders(len(cfg.Server.TrustedProxies) > 0)

	// Drive the session cookie's Secure flag from config (defaults to the base_url
	// scheme). This applies to login, the OAuth callback, and logout uniformly.
	handlers.SetCookieSecure(cfg.Security.CookieSecure)

	// Initialize handlers
	authHandler := handlers.NewAuthHandler(authService, auditService)
	userHandler := handlers.NewUserHandler(userService)
	repoHandler := handlers.NewRepositoryHandler(repoService, cloneService, tagService, auditService, database.GetDB())
	cloneHandler := handlers.NewCloneHandler(cloneService)
	apiKeyHandler := handlers.NewAPIKeyHandler(apiKeyService)
	webhookHandler := handlers.NewWebhookHandler(webhookService)
	tagHandler := handlers.NewTagHandler(tagService)
	dashboardHandler := handlers.NewDashboardHandler(dashboardService, cloneService, database.GetDB())
	dashboardHandler.SetWorkerProviders(cloneWorker.QueueDepth, cloneWorker.MaxConcurrent)
	dashboardHandler.SetGitOps(gitOps)
	healthHandler := handlers.NewHealthHandler(Version, BuildTime, database.GetDB())
	healthHandler.SetQueueDepthProvider(cloneWorker.QueueDepth)
	oauthHandler := handlers.NewOAuthHandler(oauthService, authService)
	backupHandler := handlers.NewBackupHandler(backupService)
	configHandler := handlers.NewConfigHandler(configService)
	gitHealthHandler := handlers.NewGitHealthHandler(healthService)
	metricsHandler := handlers.NewMetricsHandler()
	webHandler := handlers.NewWebHandler(Version)
	browseHandler := handlers.NewBrowseHandler(repoService)

	// Initialize middleware. The auth middleware gets the DB handle explicitly
	// (database.GetDB() is ready here, after Connect) rather than reaching for the
	// global inside its request-path validators.
	authMiddleware := middleware.NewAuthMiddleware(database.GetDB())
	defer authMiddleware.Stop()
	// Let the auth service evict the middleware's in-memory auth cache on logout /
	// password change so a revoked credential is not honored for the cache TTL.
	authService.SetAuthCache(authMiddleware.Cache())
	userService.SetAuthCache(authMiddleware.Cache())
	apiKeyService.SetAuthCache(authMiddleware.Cache())
	corsConfig := middleware.DefaultCORSConfig()
	// Convert the configured per-minute budgets to per-second refill rates with
	// one minute's worth of burst. Authentication endpoints get their own,
	// tighter budget (security.rate_limit.auth_requests_per_minute).
	rateLimiter := middleware.NewRateLimiter(
		middleware.PerMinute(cfg.Security.RateLimit.APIRequestsPerMinute),
		middleware.PerMinute(cfg.Security.RateLimit.AuthRequestsPerMinute),
	)
	defer rateLimiter.Stop()
	loggerConfig := middleware.DefaultLoggerConfig()
	csrfMiddleware, err := middleware.CrossOriginProtection(cfg.Server.BaseURL)
	if err != nil {
		log.Fatalf("Failed to initialize cross-origin protection: %v", err)
	}

	// Initialize Gin router
	router := setupRouter(
		cfg,
		authMiddleware,
		corsConfig,
		rateLimiter,
		loggerConfig,
		csrfMiddleware,
		authHandler,
		userHandler,
		repoHandler,
		cloneHandler,
		apiKeyHandler,
		webhookHandler,
		tagHandler,
		dashboardHandler,
		healthHandler,
		oauthHandler,
		backupHandler,
		configHandler,
		gitHealthHandler,
		metricsHandler,
		webHandler,
		browseHandler,
	)

	// Create HTTP server
	srv := &http.Server{
		Addr:         fmt.Sprintf("%s:%d", cfg.Server.Host, cfg.Server.Port),
		Handler:      withoutForwardedPrefix(router),
		ReadTimeout:  cfg.Server.ReadTimeout,
		WriteTimeout: cfg.Server.WriteTimeout,
		IdleTimeout:  cfg.Server.IdleTimeout,
	}

	// Start server in goroutine
	go func() {
		log.Printf("Server starting on %s:%d", cfg.Server.Host, cfg.Server.Port)
		if cfg.Server.TLS.Enabled {
			if err := srv.ListenAndServeTLS(cfg.Server.TLS.Cert, cfg.Server.TLS.Key); err != nil && err != http.ErrServerClosed {
				log.Fatalf("Server failed: %v", err)
			}
		} else {
			if err := srv.ListenAndServe(); err != nil && err != http.ErrServerClosed {
				log.Fatalf("Server failed: %v", err)
			}
		}
	}()

	// Wait for interrupt signal
	quit := make(chan os.Signal, 1)
	signal.Notify(quit, syscall.SIGINT, syscall.SIGTERM)
	<-quit

	log.Println("Shutting down server...")

	// Graceful shutdown with timeout
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()

	if err := srv.Shutdown(ctx); err != nil {
		log.Fatalf("Server forced to shutdown: %v", err)
	}

	log.Println("Server exited properly")
}

// generateBootstrapPassword returns a cryptographically random URL-safe password.
func generateBootstrapPassword(nBytes int) (string, error) {
	b := make([]byte, nBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(b), nil
}

// createDefaultAdmin creates a default admin user if no users exist
func createDefaultAdmin() error {
	db := database.GetDB()
	var count int64
	if err := db.Model(&models.User{}).Count(&count).Error; err != nil {
		return fmt.Errorf("failed to count users: %w", err)
	}
	if count > 0 {
		if os.Getenv("GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD_RESET") == "true" {
			// Fail closed: every step of the forced reset must succeed, and the
			// admin row must actually be updated, before we log success or disclose
			// the password. Ignoring these errors could otherwise leave the admin
			// with an unknown/unchanged password while reporting a reset.
			bootstrapPassword := os.Getenv("GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD")
			if bootstrapPassword != "" {
				if err := validator.ValidatePassword(bootstrapPassword); err != nil {
					return fmt.Errorf("GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD does not meet the password policy: %w", err)
				}
			} else {
				pw, genErr := generateBootstrapPassword(24)
				if genErr != nil {
					return fmt.Errorf("failed to generate bootstrap admin password: %w", genErr)
				}
				bootstrapPassword = pw
			}
			hashedPassword, err := bcrypt.GenerateFromPassword([]byte(bootstrapPassword), bcrypt.DefaultCost)
			if err != nil {
				return fmt.Errorf("failed to hash admin password for reset: %w", err)
			}
			passwordStr := string(hashedPassword)
			result := db.Model(&models.User{}).Where("username = ?", "admin").Update("password_hash", passwordStr)
			if result.Error != nil {
				return fmt.Errorf("failed to reset admin password: %w", result.Error)
			}
			if result.RowsAffected == 0 {
				return errors.New("admin password reset requested but no 'admin' user was updated")
			}
			if os.Getenv("GITMIRRORS_BOOTSTRAP_SHOW_PASSWORD") == "true" {
				// Intentional operator opt-in: print the reset password on stdout
				// only when explicitly requested. Preferred over persisting it to a
				// file (which would keep the secret on disk). CodeQL
				// go/clear-text-logging flags this reviewed exception (dismissed in
				// the Security tab; in-source CodeQL comments are not honored).
				// #nosec G706 - Explicit operator opt-in to print the password to logs.
				log.Printf("=== ADMIN PASSWORD RESET (username: admin) — new password: %q ===", bootstrapPassword)
			} else {
				log.Println("Admin password forcefully reset from GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD.")
			}
		} else {
			log.Println("Users already exist, skipping default admin creation")
		}
		return nil
	}
	// Determine the initial admin password. Prefer an operator-supplied secret;
	// otherwise generate a strong random one (which is not logged by default).
	// This avoids baking a universal default password into every deployment.
	bootstrapPassword := os.Getenv("GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD")
	generated := false
	if bootstrapPassword != "" {
		// Only the operator-supplied value is checked; the generated one is
		// long and random but may not match every configured character rule.
		if err := validator.ValidatePassword(bootstrapPassword); err != nil {
			return fmt.Errorf("GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD does not meet the password policy: %w", err)
		}
	} else {
		pw, genErr := generateBootstrapPassword(24)
		if genErr != nil {
			return fmt.Errorf("failed to generate bootstrap admin password: %w", genErr)
		}
		bootstrapPassword = pw
		generated = true
	}

	hashedPassword, err := bcrypt.GenerateFromPassword([]byte(bootstrapPassword), bcrypt.DefaultCost)
	if err != nil {
		return fmt.Errorf("failed to hash password: %w", err)
	}
	passwordStr := string(hashedPassword)
	admin := &models.User{
		ID:           uuid.New(),
		Username:     "admin",
		Email:        "admin@gitmirrors.local",
		PasswordHash: &passwordStr,
		Role:         "admin",
		IsActive:     true,
	}
	if err := db.Create(admin).Error; err != nil {
		return fmt.Errorf("failed to create admin user: %w", err)
	}
	switch {
	case !generated:
		log.Println("Default admin user created (username: admin) from GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD - change on first login")
	case os.Getenv("GITMIRRORS_BOOTSTRAP_SHOW_PASSWORD") == "true":
		// Intentional operator opt-in: print the one-time generated password once
		// at startup only when explicitly requested. Preferred over persisting it
		// to a file (which would keep the secret on disk). CodeQL
		// go/clear-text-logging flags this reviewed exception (dismissed in the
		// Security tab; in-source CodeQL comments are not honored by code scanning).
		// #nosec G706 - Explicit operator opt-in to print the password to logs.
		log.Printf("=== INITIAL ADMIN CREATED (username: admin) — one-time generated password: %s — change it immediately after first login ===", bootstrapPassword)
	default:
		// Never log the generated secret by default. Direct the operator to
		// provide a password or opt in to a one-time display.
		log.Println("Initial admin user 'admin' created with a random password that was NOT logged. " +
			"Set GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD before first start to choose it, " +
			"or set GITMIRRORS_BOOTSTRAP_SHOW_PASSWORD=true to print the generated one once at startup.")
	}
	defaultTags := []models.Tag{
		{Name: "production", Color: "#ef4444"},
		{Name: "staging", Color: "#f59e0b"},
		{Name: "development", Color: "#22c55e"},
		{Name: "archived", Color: "#6b7280"},
	}
	for _, tag := range defaultTags {
		var existing models.Tag
		if err := db.Where("name = ?", tag.Name).First(&existing).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				tag.ID = uuid.New()
				if err := db.Create(&tag).Error; err != nil {
					return fmt.Errorf("failed to create default tag %s: %w", tag.Name, err)
				}
			} else {
				return fmt.Errorf("failed to query default tag %s: %w", tag.Name, err)
			}
		}
	}
	log.Println("Default tags created")
	return nil
}

// setupRouter configures the Gin router with middleware and routes
func setupRouter(
	cfg *config.Config,
	authMiddleware *middleware.AuthMiddleware,
	corsConfig *middleware.CORSConfig,
	rateLimiter *middleware.RateLimiter,
	loggerConfig *middleware.LoggerConfig,
	csrfMiddleware gin.HandlerFunc,
	authHandler *handlers.AuthHandler,
	userHandler *handlers.UserHandler,
	repoHandler *handlers.RepositoryHandler,
	cloneHandler *handlers.CloneHandler,
	apiKeyHandler *handlers.APIKeyHandler,
	webhookHandler *handlers.WebhookHandler,
	tagHandler *handlers.TagHandler,
	dashboardHandler *handlers.DashboardHandler,
	healthHandler *handlers.HealthHandler,
	oauthHandler *handlers.OAuthHandler,
	backupHandler *handlers.BackupHandler,
	configHandler *handlers.ConfigHandler,
	gitHealthHandler *handlers.GitHealthHandler,
	metricsHandler *handlers.MetricsHandler,
	webHandler *handlers.WebHandler,
	browseHandler *handlers.BrowseHandler,
) *gin.Engine {
	gin.SetMode(gin.ReleaseMode)
	router := gin.New()

	// Only honor X-Forwarded-For / X-Real-IP from the configured reverse proxies.
	// Gin trusts every peer by default, which would let any client pick its own
	// ClientIP() and so dodge the per-IP rate limiter and forge audit-log IPs.
	// An empty list disables forwarded-header trust entirely.
	if err := router.SetTrustedProxies(cfg.Server.TrustedProxies); err != nil {
		log.Fatalf("Invalid server.trusted_proxies: %v", err)
	}

	// HTML templates must be loaded before the first request.
	router.HTMLRender = loadTemplates()

	// Middleware - add panic recovery
	router.Use(gin.Recovery())
	router.Use(middleware.MaxBodySize(1 << 20))
	router.Use(middleware.GinLogger())
	router.Use(middleware.CORS(corsConfig))
	router.Use(rateLimiter.Middleware())
	router.Use(middleware.SecurityHeaders(cfg))
	// Reject cross-origin state-changing requests made with the session cookie.
	router.Use(csrfMiddleware)
	if cfg.Monitoring.MetricsEnabled {
		router.Use(middleware.Metrics())
	}

	// Static file serving. Registered AFTER the global middleware chain so
	// SecurityHeaders (CSP, HSTS, etc.) applies to static responses as well.
	// Each tree carries StaticCacheControl so browsers cache assets for an
	// hour and then revalidate (gin's file server answers If-Modified-Since
	// with a 304).
	staticCache := middleware.StaticCacheControl()
	router.Group("/static", staticCache).Static("/", "./static")
	router.Group("/assets", staticCache).Static("/", "./internal/web/static")

	// Response compression for API + HTML responses. DefaultCompression balances CPU
	// and ratio. Exclusions:
	//   - the Prometheus metrics path: scrapers negotiate their own encoding and the
	//     text exposition format is cheap; compressing it just burns CPU;
	//   - the live log WebSockets (per-repo and dashboard-firehose /logs/stream):
	//     a hijacked/upgraded connection must not be wrapped by the gzip writer
	//     (gzip also self-excludes Connection: Upgrade, but the explicit rule
	//     documents the intent);
	//   - the repo archive download (already a compressed .zip/.tar.gz — re-gzipping
	//     wastes CPU for no gain);
	//   - the two ETag-cached read endpoints (repositories list, dashboard overview):
	//     they are served with conditional-request 304s by the ETag middleware, whose
	//     empty-body 304 path must not be wrapped by the gzip writer.
	router.Use(gzip.Gzip(gzip.DefaultCompression,
		gzip.WithExcludedPaths([]string{cfg.Monitoring.MetricsPath}),
		gzip.WithExcludedPathsRegexs([]string{
			`^/api/v1/repositories/[^/]+/logs/stream$`,
			`^/api/v1/dashboard/logs/stream$`,
			`^/api/v1/repos(?:itories)?/[^/]+/download$`,
			`^/api/v1/repositories$`,
			`^/api/v1/dashboard/overview$`,
		}),
	))

	// Prometheus metrics endpoint (no auth required)
	if cfg.Monitoring.MetricsEnabled {
		router.GET(cfg.Monitoring.MetricsPath, metricsHandler.GetMetrics)
	}

	// Web UI Routes
	router.GET("/login", webHandler.Login)
	router.GET("/", webHandler.Index)

	webGroup := router.Group("/")
	webGroup.Use(authMiddleware.WebMiddleware())
	{
		webGroup.GET("/dashboard", webHandler.Dashboard)
		webGroup.GET("/config", webHandler.Config)
		webGroup.GET("/repos", webHandler.RepoList)
		webGroup.GET("/repos/:id", webHandler.RepoDetail)
		webGroup.GET("/repos/:id/commit/:sha", webHandler.RepoCommit)
		webGroup.GET("/search", webHandler.Search)
		webGroup.GET("/jobs", webHandler.JobsList)
	}

	// Health check endpoints (no auth required). They accept GET and HEAD because
	// container healthchecks use `wget --spider` (a HEAD request), and Gin does not
	// route HEAD to a GET-only handler (it would 404).
	healthMethods := []string{http.MethodGet, http.MethodHead}
	router.Match(healthMethods, "/api/v1/health", healthHandler.GetHealth)
	router.Match(healthMethods, "/api/v1/health/live", healthHandler.GetHealthLive)
	router.Match(healthMethods, "/api/v1/health/ready", healthHandler.GetHealthReady)
	router.Match(healthMethods, "/api/v1/health/git-servers", gitHealthHandler.GetGitServerHealth)

	// API v1 group
	v1 := router.Group("/api/v1")
	{
		// Auth routes
		auth := v1.Group("/auth")
		{
			auth.POST("/login", authHandler.Login)
			auth.POST("/logout", authHandler.Logout)
			auth.GET("/me", authMiddleware.Middleware(), authHandler.Me)
			auth.POST("/refresh", authHandler.Refresh)
			auth.POST("/change-password", authMiddleware.Middleware(), authHandler.ChangePassword)
		}

		// OAuth routes
		oauth := v1.Group("/oauth")
		{
			oauth.GET("/status", authMiddleware.Middleware(), oauthHandler.GetStatus)
			oauth.POST("/github/manifest-setup", authMiddleware.Middleware(), middleware.RequireAdmin(), oauthHandler.ManifestSetup)
			oauth.GET("/github/manifest-callback", oauthHandler.ManifestCallback)
			oauth.GET("/:provider/login", oauthHandler.LoginWithProvider)
			oauth.GET("/:provider/callback", oauthHandler.Callback)
			oauth.POST("/:provider/link", authMiddleware.Middleware(), oauthHandler.LinkAccount)
			oauth.GET("/:provider/link/callback", authMiddleware.Middleware(), oauthHandler.LinkCallback)
			oauth.DELETE("/:provider/unlink", authMiddleware.Middleware(), oauthHandler.UnlinkAccount)
		}

		// User routes
		users := v1.Group("/users")
		users.Use(authMiddleware.Middleware())
		{
			users.GET("", middleware.RequireAdmin(), userHandler.ListUsers)
			users.POST("", middleware.RequireAdmin(), userHandler.CreateUser)
			users.GET("/me", userHandler.GetCurrentUser)
			users.GET("/:id", middleware.RequireAdmin(), userHandler.GetUser)
			users.PUT("/:id", middleware.RequireAdmin(), userHandler.UpdateUser)
			users.DELETE("/:id", middleware.RequireAdmin(), userHandler.DeleteUser)
			users.PATCH("/:id/status", middleware.RequireAdmin(), userHandler.SetUserStatus)
		}

		// Global search route
		v1.GET("/search", authMiddleware.Middleware(), repoHandler.GlobalSearch)

		// Repository routes
		repos := v1.Group("/repositories")
		repos.Use(authMiddleware.Middleware())
		{
			// ETag-cached: the list is polled by the UI, so an unchanged list costs
			// only a 304. Excluded from gzip (see the gzip exclusions above).
			repos.GET("", middleware.ETag(), repoHandler.ListRepositories)
			repos.POST("", repoHandler.CreateRepository)
			repos.GET("/paperbin", repoHandler.GetPaperbin)
			repos.GET("/:id", repoHandler.GetRepository)
			// Mutating routes are limited to the repository's owner or an admin;
			// reads stay available to every authenticated user.
			repoOwner := authMiddleware.RequireRepoOwnerOrAdmin("id")
			repos.PUT("/:id", repoOwner, repoHandler.UpdateRepository)
			repos.DELETE("/:id", repoOwner, repoHandler.DeleteRepository)
			repos.POST("/:id/restore", repoOwner, repoHandler.RestoreRepository)
			repos.DELETE("/:id/force", repoOwner, repoHandler.PermanentDeleteRepository)
			repos.POST("/:id/paperbin/branches/:branchId/restore", repoOwner, repoHandler.RestoreBranch)
			repos.DELETE("/:id/paperbin/branches/:branchId", repoOwner, repoHandler.PermanentDeleteBranch)
			repos.PATCH("/:id/status", repoOwner, repoHandler.SetRepositoryStatus)
			repos.POST("/:id/clone", repoOwner, repoHandler.TriggerClone)
			repos.GET("/:id/logs", repoHandler.GetRepositoryLogs)
			repos.GET("/:id/logs/stream", repoHandler.StreamRepositoryLogs)
			repos.GET("/:id/jobs", cloneHandler.ListRepositoryJobs)

			// Canonical git-browse routes (the deprecated /api/v1/repos alias was
			// removed in Phase 6 once the frontend migrated to this /repositories
			// prefix). Same :id param name as the rest of the group, so there is no
			// gin route conflict.
			repos.GET("/:id/refs", browseHandler.GetRefs)
			repos.GET("/:id/tree", browseHandler.GetTree)
			repos.GET("/:id/blob", browseHandler.GetBlob)
			repos.GET("/:id/commits", browseHandler.GetCommits)
			repos.GET("/:id/commit/:sha", browseHandler.GetCommit)
			repos.GET("/:id/download", browseHandler.DownloadRepo)
		}

		// Clone job routes
		jobs := v1.Group("/clone-jobs")
		jobs.Use(authMiddleware.Middleware())
		{
			jobs.GET("", cloneHandler.ListCloneJobs)
			jobs.GET("/:id", cloneHandler.GetCloneJob)
			jobs.POST("/:id/cancel", authMiddleware.RequireCloneJobOwnerOrAdmin("id"), cloneHandler.CancelCloneJob)
			jobs.GET("/:id/logs", cloneHandler.GetCloneJobLogs)
		}

		// API Key routes
		apiKeys := v1.Group("/api-keys")
		apiKeys.Use(authMiddleware.Middleware())
		{
			apiKeys.GET("", apiKeyHandler.ListAPIKeys)
			apiKeys.POST("", apiKeyHandler.CreateAPIKey)
			apiKeys.DELETE("/:id", apiKeyHandler.DeleteAPIKey)
			apiKeys.POST("/:id/revoke", apiKeyHandler.RevokeAPIKey)
		}

		// Webhook routes
		webhooks := v1.Group("/webhooks")
		webhooks.Use(authMiddleware.Middleware())
		{
			webhooks.GET("", webhookHandler.ListWebhooks)
			webhooks.POST("", webhookHandler.CreateWebhook)
			webhooks.GET("/:id", webhookHandler.GetWebhook)
			webhooks.PUT("/:id", webhookHandler.UpdateWebhook)
			webhooks.DELETE("/:id", webhookHandler.DeleteWebhook)
			webhooks.GET("/:id/deliveries", webhookHandler.GetWebhookDeliveries)
			webhooks.POST("/:id/test", webhookHandler.TestWebhook)
		}

		// Tag routes
		tags := v1.Group("/tags")
		tags.Use(authMiddleware.Middleware())
		{
			tags.GET("", tagHandler.ListTags)
			tags.POST("", middleware.RequireAdmin(), tagHandler.CreateTag)
			tags.GET("/:id", tagHandler.GetTag)
			tags.PUT("/:id", middleware.RequireAdmin(), tagHandler.UpdateTag)
			tags.DELETE("/:id", middleware.RequireAdmin(), tagHandler.DeleteTag)
		}

		// Repository tag routes
		repoTags := v1.Group("/repositories/:id/tags")
		repoTags.Use(authMiddleware.Middleware())
		{
			repoTagOwner := authMiddleware.RequireRepoOwnerOrAdmin("id")
			repoTags.GET("", tagHandler.GetRepositoryTags)
			repoTags.POST("", repoTagOwner, tagHandler.AddTagToRepository)
			repoTags.DELETE("/:tagId", repoTagOwner, tagHandler.RemoveTagFromRepository)
			repoTags.PUT("", repoTagOwner, tagHandler.SetRepositoryTags)
		}

		// Dashboard routes
		dashboard := v1.Group("/dashboard")
		dashboard.Use(authMiddleware.Middleware())
		{
			dashboard.GET("/stats", dashboardHandler.GetStats)
			dashboard.GET("/chart-data", dashboardHandler.GetChartData)
			dashboard.GET("/top-repositories", dashboardHandler.GetTopRepositories)
			dashboard.GET("/recent-jobs", dashboardHandler.GetRecentJobs)
			dashboard.GET("/timeline", dashboardHandler.GetTimeline)
			dashboard.GET("/paperbin-quota", dashboardHandler.GetPaperbinQuota)
			// Live combined feed of every currently-running clone job's progress
			// output, tagged by repository. See the /logs/stream gzip exclusion above.
			dashboard.GET("/logs/stream", dashboardHandler.StreamDashboardLogs)
			// Combined single-request payload for the dashboard view. ETag-cached so
			// frequent polling that finds nothing changed costs only a 304. Inherits
			// the "dashboard:" rate-limit tier via its path prefix.
			dashboard.GET("/overview", middleware.ETag(), dashboardHandler.GetOverview)
		}

		// Backup routes
		backup := v1.Group("/backup")
		backup.Use(authMiddleware.Middleware())
		{
			backup.GET("/export", backupHandler.Export)
			backup.POST("/import", backupHandler.Import)
		}

		// Config routes
		configRoutes := v1.Group("/config")
		configRoutes.Use(authMiddleware.Middleware())
		{
			configRoutes.GET("", configHandler.GetConfig)
			configRoutes.PUT("", middleware.RequireAdmin(), configHandler.UpdateConfig)
			configRoutes.PUT("/oauth", middleware.RequireAdmin(), configHandler.UpdateOAuthSettings)
			configRoutes.GET("/maintenance", configHandler.GetMaintenanceMode)
			configRoutes.PUT("/maintenance", middleware.RequireAdmin(), configHandler.UpdateMaintenanceMode)
			configRoutes.GET("/quota", configHandler.GetQuota)
			configRoutes.PUT("/quota", middleware.RequireAdmin(), configHandler.UpdateQuota)
		}

		// Incoming webhook receiver (no auth required, uses HMAC signature)
		v1.POST("/webhooks/receive", webhookHandler.ReceiveWebhook)
	}

	return router
}

// CustomHTMLRenderer is a custom HTML renderer for Gin that prevents template block collisions.
type CustomHTMLRenderer map[string]*template.Template

func (r CustomHTMLRenderer) Instance(name string, data any) render.Render {
	return render.HTML{
		Template: r[name],
		Name:     name,
		Data:     data,
	}
}

func loadTemplates() CustomHTMLRenderer {
	r := make(CustomHTMLRenderer)
	r["login.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/login.html"))
	r["dashboard.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/dashboard.html"))
	r["config.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/config.html"))
	r["repos.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/repos.html"))
	r["repo_detail.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/repo_detail.html"))
	r["repo_commit.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/repo_commit.html"))
	r["search.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/search.html"))
	r["jobs.html"] = template.Must(template.ParseFiles("internal/web/templates/base.html", "internal/web/templates/jobs.html"))
	return r
}

// withoutForwardedPrefix rejects an unsupported proxy header before Gin can
// consult it during route lookup and trailing-slash redirects.
func withoutForwardedPrefix(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		if _, present := req.Header["X-Forwarded-Prefix"]; present {
			req = req.Clone(req.Context())
			req.Header.Del("X-Forwarded-Prefix")
		}
		next.ServeHTTP(w, req)
	})
}
