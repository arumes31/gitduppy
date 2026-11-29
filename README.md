<p align="center">
  <img src="./assets/readme/hero.svg" width="100%" alt="GitDuppy mirrors repositories from GitHub, GitLab or any Git URL to a server you control">
</p>

<p align="center">
  <a href="https://github.com/arumes31/gitduppy/actions"><img src="https://github.com/arumes31/gitduppy/actions/workflows/build.yml/badge.svg" alt="CI/CD"></a>
  <a href="https://go.dev"><img src="https://img.shields.io/badge/go-1.27-blue" alt="Go 1.27"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT License"></a>
</p>

# GitDuppy

GitDuppy keeps a self-hosted copy of your Git repositories. Point it at GitHub, GitLab or any Git URL and it syncs on a schedule, so the code (and, for GitHub, the issues, pull requests, releases and wikis) is still on your own server if the upstream goes away. You browse the mirrors in a web UI, manage them over a REST API, and run it all with Docker Compose.

## What it does

- **Scheduled mirroring** of any Git repository, with per-repository schedules, manual sync and cancellable jobs.
- **GitHub metadata mirroring**: issues, pull requests, releases and wikis, not only the Git history.
- **In-browser repository browser**: files, branches and tags, commit history and line-by-line diffs.
- **Accounts and access**: local accounts, GitHub/GitLab/Google OAuth sign-in, API keys, and admin/user roles. Only a repository's creator or an admin can change it.
- **Operations**: audit log, health monitoring, Prometheus metrics, signed inbound and outbound webhooks, and backup export/import.
- **Security defaults**: repository credentials encrypted at rest with AES-256-GCM, origin-based CSRF protection, SSRF guards on webhooks and clone URLs, and rate limiting.

## Web interface

After login, the UI is at `http://localhost:7659`.

| Page | URL | What you see |
| :--- | :--- | :--- |
| Dashboard | `/dashboard` | Live sync timeline, totals and recent jobs |
| Repositories | `/repos` | Searchable grid of mirrors with health status and quick actions |
| Repository browser | `/repos/:id` | Files and folders with a branch/tag switcher and syntax highlighting |
| Commit history | `/repos/:id` → View Commit History | Paginated commit log |
| Commit detail | `/repos/:id/commit/:sha` | One commit with its full diff |
| Settings | `/config` | Configuration, OAuth integrations, maintenance mode and quotas |

## Quick Start

The easiest way to get started is using Docker Compose:

```bash
# Clone the repository
git clone https://github.com/arumes31/gitduppy.git
cd gitduppy

# Copy the example configuration file
cp config.example.yaml config.yaml

# Create .env with a credential-encryption key (required; there is no default)
echo "ENCRYPTION_KEY=$(openssl rand -hex 32)" > .env

# Start the services
docker compose up -d --build

# Access the dashboard at http://localhost:7659/login (or http://localhost:8080 inside the container)
```

### First-Run Administrator Account

On the first run (when no users exist yet), GitDuppy seeds a single administrator account:
- **Username**: `admin`
- **Email**: `admin@gitmirrors.local`

There is **no universal default password**, and the initial password is **never written to the application logs**. Establish it one of two ways:

1. **Operator-provided secret (recommended):** set the `GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD` environment variable before the first start. That value becomes the initial admin password, and you already know it out-of-band.
2. **Auto-generated secret:** if the variable is unset, GitDuppy generates a strong random password but does **not** display it. To retrieve it for the very first login, opt in explicitly by also setting `GITMIRRORS_BOOTSTRAP_SHOW_PASSWORD=true`, which prints the generated password **once** at startup. Leave this unset in normal operation.

> [!IMPORTANT]
> Prefer supplying `GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD` over the one-time display. Log in with the initial password and change it immediately via the change-password flow. The password is stored only as a bcrypt hash, never in plaintext.

### Build from source

Build and run the server binary. It needs a PostgreSQL database (see `config.example.yaml`) and the master key, which Compose would otherwise take from `.env`:

```bash
# Generate once and keep it: stored credentials cannot be decrypted with a different key
export GITMIRRORS_SECURITY_MASTER_KEY=<64-char hex from openssl rand -hex 32>
go build -o gitduppy ./cmd/server
./gitduppy
```

## Configuration

GitDuppy can be configured via a YAML configuration file (`config.yaml`) or by environment variables. 

All environment variables are prefixed with `GITMIRRORS_` and map to the YAML structure using underscores instead of dots (e.g., `security.master_key` maps to `GITMIRRORS_SECURITY_MASTER_KEY`).

### Core Authentication & Security Configurations

To secure your installation, generate a master key for credential encryption (required). The session secret and CSRF key are still accepted but currently reserved: sessions are random server-side tokens, and CSRF protection checks `Sec-Fetch-Site`/`Origin` on cookie-authenticated requests (set `server.base_url` to your public URL so it is trusted behind a proxy). Each key is a 256-bit value. The **Session Secret** and **CSRF Key** must be **exactly 32 characters long**; the **Master Key** must be either a 32-character string **or** a 64-character hex-encoded value (which decodes to 32 bytes):

1. **Master Key** (`GITMIRRORS_SECURITY_MASTER_KEY` / `security.master_key`): the AES-256 key used to encrypt repository credentials in the database. Accepts either a 32-character string **or** a 64-character hex-encoded key (e.g. `openssl rand -hex 32`).
2. **Session Secret** (`GITMIRRORS_SECURITY_SESSION_SECRET` / `security.session_secret`): a 32-character secret (reserved; not currently used for signing).
3. **CSRF Key** (`GITMIRRORS_SECURITY_CSRF_KEY` / `security.csrf_key`): a 32-character key (reserved; CSRF protection is origin-based).

> [!IMPORTANT]
> The server refuses to start with a published placeholder master key (such as the old compose default `your-32-byte-long-encryption-key`) or a trivially weak one. If an existing deployment already encrypted credentials with such a key, set `GITMIRRORS_SECURITY_ALLOW_INSECURE_MASTER_KEY=true` to keep it running, then rotate the key and re-enter repository credentials.

### Network and access hardening

- **Trusted proxies** (`server.trusted_proxies` / `GITMIRRORS_SERVER_TRUSTED_PROXIES`, comma-separated): `X-Forwarded-For` is honored only from these addresses. Leave empty when clients connect directly. Behind Caddy or nginx, list the proxy (or its network CIDR); otherwise every client shares the proxy's rate-limit bucket.
- **Outbound targets** (`security.allow_private_network_targets`): webhooks cannot reach loopback, private-network, link-local or cloud-metadata addresses, do not follow redirects, and clone URLs cannot resolve to loopback or link-local addresses. Set `true` to allow loopback and private targets (for example a CI server on your LAN); link-local and metadata addresses are always blocked.
- **Inbound webhooks** (`POST /api/v1/webhooks/receive`) must be signed: a webhook without a secret rejects deliveries.
- **Repository permissions**: any signed-in user can view repositories, but only the repository's creator or an admin can change, delete, restore, re-clone or retag it, or cancel its jobs. A repository's URL cannot be moved to a different host without entering its credentials again.

#### Generating Keys
Generate a 32-character secret (works for all three keys) with:
- **Bash**: `openssl rand -hex 16`
- **PowerShell**: `-join ((1..16 | % { '{0:x2}' -f (Get-Random -Min 0 -Max 256) }))`

> [!WARNING]
> `openssl rand -hex 32` produces **64** characters. That is accepted for the master key (decoded from hex), but the session and CSRF keys must be exactly 32 characters — use `openssl rand -hex 16` for those.

### OAuth2 Configurations

GitDuppy supports GitHub, GitLab, and Google OAuth2 for user authentication. These can be configured in your `config.yaml` or via env variables:

- **GitHub OAuth & App Integration**:
  - `GITMIRRORS_OAUTH_GITHUB_CLIENT_ID` / `oauth.github.client_id`
  - `GITMIRRORS_OAUTH_GITHUB_CLIENT_SECRET` / `oauth.github.client_secret`
  - `GITMIRRORS_OAUTH_GITHUB_REDIRECT_URL` (e.g., `http://localhost:7659/api/v1/oauth/github/callback`)
  - Default Scopes: `read:user`, `user:email`, `repo` (the `repo` scope is required for auto-discovering and mirroring private repositories).
  - Status Panel: The Configuration page features a live **GitHub Integration Status** card displaying App setup state, user connection state, active scopes, and a **Sync Repositories Now** button.
- **GitLab OAuth**:
  - `GITMIRRORS_OAUTH_GITLAB_CLIENT_ID` / `oauth.gitlab.client_id`
  - `GITMIRRORS_OAUTH_GITLAB_CLIENT_SECRET` / `oauth.gitlab.client_secret`
  - `GITMIRRORS_OAUTH_GITLAB_REDIRECT_URL`
- **Google OAuth**:
  - `GITMIRRORS_OAUTH_GOOGLE_CLIENT_ID` / `oauth.google.client_id`
  - `GITMIRRORS_OAUTH_GOOGLE_CLIENT_SECRET` / `oauth.google.client_secret`
  - `GITMIRRORS_OAUTH_GOOGLE_REDIRECT_URL`
- **Sign-up control**: signing in with an OAuth identity that has no account creates one. Such accounts are **inactive until an admin enables them**, unless `oauth.auto_activate` (`GITMIRRORS_OAUTH_AUTO_ACTIVATE`) is `true`. Restrict who may self-register with `oauth.allowed_email_domains` (`GITMIRRORS_OAUTH_ALLOWED_EMAIL_DOMAINS`, comma-separated, e.g. `example.com`).

### Configuration File
Reference the provided `config.example.yaml` file for complete configuration options. Create a `config.yaml` file in the root directory or specify its path with the `CONFIG_FILE` environment variable.

## Deployment

For production deployments, use the provided Docker Compose files:

- **Development**: `docker-compose.yml`
- **Production**: `docker-compose.prod.yml` with Caddy reverse proxy

The Caddy configuration is located at [deployments/caddy/Caddyfile](deployments/caddy/Caddyfile).

## API Reference

GitDuppy exposes a RESTful API under `/api/v1/`:

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/api/v1/auth/login` | Authenticate with username and password |
| `GET` | `/api/v1/auth/me` | Retrieve profile of the current authenticated user |
| `GET` | `/api/v1/repositories` | List all mirrored repositories (supports pagination & filtering) |
| `POST` | `/api/v1/repositories` | Register a new repository for mirroring |
| `GET` | `/api/v1/repositories/:id` | Get details and health metrics for a repository |
| `POST` | `/api/v1/repositories/:id/sync` | Trigger an immediate sync/clone job |
| `GET` | `/api/v1/clone-jobs` | List recent sync and clone execution jobs |
| `POST` | `/api/v1/clone-jobs/:id/cancel` | Cancel an in-progress sync job |
| `POST` | `/api/v1/webhooks/receive` | Signed webhook receiver for upstream Git provider push events |
| `GET` | `/api/v1/health` | Service health status check |

## Security

GitDuppy implements defense-in-depth security:

- **Credential Encryption**: Sensitive credentials (personal access tokens, SSH keys) are encrypted in PostgreSQL using AES-256 GCM via `GITMIRRORS_SECURITY_MASTER_KEY`.
- **CSRF & Origin Hardening**: Cookie-authenticated state changes require matching origin headers (`Sec-Fetch-Site` and `Origin` validation).
- **SSRF Prevention**: Webhook dispatch and clone URL resolution enforce strict private-network and link-local address blocking by default (`security.allow_private_network_targets: false`).
- **Rate Limiting**: Multi-tiered rate limiters protect authentication, expensive search queries, and general API endpoints.
- **Audit Logging**: Comprehensive structured audit logs capture every access and administrative mutation.

## Database migrations

GitDuppy manages its schema in two layers that run in order at startup:

1. **GORM AutoMigrate** owns the *base* tables and columns. It is derived directly
   from the model structs in `internal/models` and creates/updates tables to match
   them on every boot.
2. **goose SQL migrations** (embedded from `internal/database/migrations`) own the
   *constraints, indexes and data fixes* layered on top — CHECK constraints,
   `ON DELETE CASCADE` foreign keys, unique/trigram/hot-path indexes, etc. They run
   right after AutoMigrate via `goose.Up`.

Every migration is written idempotently (`IF NOT EXISTS` / guarded `DO` blocks with
`pg_constraint` lookups, `ADD CONSTRAINT ... NOT VALID`), so it is safe on both fresh
and pre-existing databases and can run on every boot. A migration failure is fatal:
the server refuses to start rather than run with a half-applied schema.

Going forward, add new integrity constraints, indexes and data backfills as a new
numbered file in `internal/database/migrations/` (e.g. `0002_*.sql`) rather than
relying on AutoMigrate.

## Contributing

Contributions are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow, and [SECURITY.md](SECURITY.md) to report a vulnerability privately.

## License

GitDuppy is licensed under the MIT License. See [LICENSE](LICENSE) for details.
