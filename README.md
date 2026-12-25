<div align="center">
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
  <img src=".github/assets/banner-light.svg" width="100%" alt="GitDuppy: mirror your Git repositories to a server you control">
</picture>

**Keep a self-hosted, scheduled mirror of your GitHub, GitLab and Git repositories.**

[Quick start](#quick-start) · [Configuration](#configuration) · [Container image][ghcr-link] · [Changelog](CHANGELOG.md) · [Security](SECURITY.md)

[![Go version][go-shield]](go.mod)
[![CI][ci-shield]][ci-link]
[![License][license-shield]][license-link]
[![GHCR][ghcr-shield]][ghcr-link]
[![Stars][stars-shield]][stars-link]

</div>

![GitDuppy walkthrough: add a local Git repository, sync the mirror, and open its README](.github/assets/demo.webp)
*Recorded using a disposable instance and a synthetic repository.*

<details>
<summary>Table of contents</summary>

- [Features](#features)
- [How it works](#how-it-works)
- [Quick start](#quick-start)
- [Installation](#installation)
- [Configuration](#configuration)
- [Documentation](#documentation)
- [Contributing](#contributing)
- [Community and support](#community-and-support)
- [Star history](#star-history)
- [License](#license)
</details>

## Features

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/features-dark.svg">
  <img src=".github/assets/features-light.svg" width="100%" alt="Six features: scheduled mirroring, GitHub metadata, repository browser, accounts and access, operations, security defaults">
</picture>

- **Scheduled mirroring** of any Git URL, with Git LFS, per-repository intervals, manual sync and cancellable jobs.
- **GitHub metadata**: issues, pull requests, releases and wikis, not only the Git history.
- **Repository browser**: files, branches, tags, commit history, diffs and code search in the web UI.
- **Accounts**: local users, GitHub/GitLab/Google OAuth, API keys, admin and user roles.
- **Operations**: audit log, health checks, Prometheus metrics, signed webhooks and configuration export.
- **Security**: credentials encrypted with AES-256-GCM, origin-based CSRF checks, SSRF guards and rate limiting.

> [!IMPORTANT]
> Signing in with GitHub, or linking a GitHub account, mirrors every non-archived repository that account can reach, including private and organization ones. Every signed-in user can read every mirror.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/how-it-works-dark.svg">
  <img src=".github/assets/how-it-works-light.svg" width="100%" alt="Four steps: add any Git URL, schedule it, mirror it to your own disk, browse it in the web UI">
</picture>

Add a Git URL in the web UI or through the API. Workers mirror it to your disk on its schedule or on demand. Postgres stores accounts, schedules, jobs and the audit log.

## Quick start

```bash
git clone https://github.com/arumes31/gitduppy.git && cd gitduppy && cp config.example.yaml config.yaml
for k in ENCRYPTION_KEY SESSION_SECRET CSRF_KEY BOOTSTRAP_ADMIN_PASSWORD; do echo "$k=$(openssl rand -hex 32)"; done > .env
docker compose -f docker-compose.ghcr.yml up -d
```

1. Open <http://localhost:7659> and sign in as `admin@gitmirrors.local` with `BOOTSTRAP_ADMIN_PASSWORD` from `.env`.
2. Change that password under **Settings**.
3. Add a small public repository, select **Sync Now** and browse the mirrored commits.
4. Keep `.env`: it holds the master key, and stored credentials cannot be decrypted without it.

## Installation

<details open>
<summary><b>Docker (GHCR)</b></summary>

Shortened from [`docker-compose.ghcr.yml`](docker-compose.ghcr.yml); the full file adds SMTP, OAuth, hardening options and a pinned Postgres digest. Secrets come from `.env`.

```yaml
services:
  gitduppy:
    image: ghcr.io/arumes31/gitduppy:latest   # pin a dev-<short sha> tag in production
    ports:
      - "7659:8080"                           # host:container
    environment:
      - GITMIRRORS_DATABASE_HOST=postgres
      - GITMIRRORS_DATABASE_NAME=gitduppy
      - GITMIRRORS_DATABASE_USER=gitduppy
      - GITMIRRORS_DATABASE_PASSWORD=${POSTGRES_PASSWORD:-gitduppy}
      - GITMIRRORS_SECURITY_MASTER_KEY=${ENCRYPTION_KEY:?ENCRYPTION_KEY is required}
      - GITMIRRORS_SECURITY_SESSION_SECRET=${SESSION_SECRET:?SESSION_SECRET is required}
      - GITMIRRORS_SECURITY_CSRF_KEY=${CSRF_KEY:?CSRF_KEY is required}
      - GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD=${BOOTSTRAP_ADMIN_PASSWORD:-}  # first start only
    volumes:                                  # must match storage.* in config.yaml
      - ./data/gitduppy/repos:/app/storage/repos
      - ./data/gitduppy/keys:/app/storage/ssh
      - ./data/gitduppy/backups:/app/storage/backups
      - ./config.yaml:/app/config.yaml:ro
    depends_on:
      postgres:
        condition: service_healthy            # wait until Postgres accepts connections
    restart: unless-stopped                   # the image has its own health check

  postgres:
    image: pgautoupgrade/pgautoupgrade:19-alpine   # Postgres 19; upgrades older data in place
    environment:
      - POSTGRES_DB=gitduppy
      - POSTGRES_USER=gitduppy
      - POSTGRES_PASSWORD=${POSTGRES_PASSWORD:-gitduppy}
      - PGDATA=/var/lib/postgresql/data       # keeps the database on the volume below
    volumes:
      - ./data/postgres:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "test ! -f \"$$PGDATA/upgrade_in_progress.lock\" && pg_isready -h 127.0.0.1 -U gitduppy -d gitduppy"]
      start_period: 15m                       # time for a one-time major upgrade
      interval: 10s
    restart: unless-stopped
```

To use an existing Postgres server, run the image alone:

```bash
openssl rand -hex 32 > gitduppy.key    # master key: create it once and keep it
docker run -d --name gitduppy -p 7659:8080 --restart unless-stopped \
  -e GITMIRRORS_DATABASE_HOST=db.example.internal -e GITMIRRORS_DATABASE_NAME=gitduppy \
  -e GITMIRRORS_DATABASE_USER=gitduppy -e GITMIRRORS_DATABASE_PASSWORD=change-me \
  -e GITMIRRORS_SECURITY_MASTER_KEY="$(cat gitduppy.key)" \
  -e GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD=change-me-too \
  -v gitduppy-storage:/app/storage ghcr.io/arumes31/gitduppy:latest
```

**Tags** published by [`docker-build.yml`](.github/workflows/docker-build.yml):

| Tag | Source |
| :--- | :--- |
| `latest`, `edge`, `dev`, `main` | Newest build of `main` |
| `dev-<short sha>`, `sha-<full sha>` | One commit; use these to pin a build |
| `X.Y.Z`, `X.Y`, `prod` | Version tags `vX.Y.Z`, which also move `latest`; none are published yet |

**Architectures:** `linux/amd64`, `linux/arm64`. Every image includes an SBOM and build provenance.

**Update:** stop the stack before you back up `./data`, because a copy of a running database may not start. Store the master key separately from that backup.

```bash
docker compose -f docker-compose.ghcr.yml pull
docker compose -f docker-compose.ghcr.yml stop -t 60
sudo cp -a data "data-backup-$(date +%F)"
docker compose -f docker-compose.ghcr.yml up -d
```

A new major Postgres version upgrades the database files in place, so this backup is the only way back. Changes to `postgresql.conf` or made with `ALTER SYSTEM` are not carried over; set them again afterwards.

<details>
<summary>Troubleshooting</summary>

- **`denied` on pull**: run `docker logout ghcr.io` and pull again; the image is public.
- **Permission errors on volumes**: the app runs as UID/GID 1000. Run `sudo chown -R 1000:1000 ./data/gitduppy`.
- **Container restarts or is unhealthy**: read `docker compose -f docker-compose.ghcr.yml logs gitduppy` (or `docker logs gitduppy` for the `docker run` form). A missing or placeholder master key stops the server at startup.
</details>
</details>

<details>
<summary><b>From source</b></summary>

Needs Go (version in [`go.mod`](go.mod)), Git and a Postgres database.

```bash
make build                       # writes bin/gitduppy
export GITMIRRORS_SECURITY_MASTER_KEY="$(openssl rand -hex 32)"    # keep this value
export GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD=change-me-too
export GITMIRRORS_DATABASE_PASSWORD=change-me GITMIRRORS_STORAGE_BASE_PATH="$PWD/data/repos"
./bin/gitduppy                   # run it from the repository root
```

`make help` lists the test, lint and Docker targets. No prebuilt binaries are published yet.
</details>

<details>
<summary><b>Production behind a reverse proxy</b></summary>

[`docker-compose.prod.yml`](docker-compose.prod.yml) builds the image locally, runs it with a read-only root filesystem and publishes plain HTTP on port 7659. It does not include a proxy or TLS: run your own in front. The [Caddyfile](deployments/caddy/Caddyfile) is a starting point that forwards to `gitduppy:8080` on the same Docker network. Set `SERVER_BASE_URL` to your public `https://` URL and `TRUSTED_PROXIES` to the proxy address.
</details>

## Configuration

Settings come from `config.yaml` (see [`config.example.yaml`](config.example.yaml)) or from environment variables. A variable is `GITMIRRORS_` plus the YAML path in upper case, with dots as underscores: `security.master_key` becomes `GITMIRRORS_SECURITY_MASTER_KEY`.

| Variable | Default | Required | Description |
| :--- | :--- | :---: | :--- |
| `GITMIRRORS_SECURITY_MASTER_KEY` | none | Yes | AES-256 key for stored credentials: 32 characters or 64 hex characters |
| `GITMIRRORS_DATABASE_HOST`, `GITMIRRORS_DATABASE_PORT` | `localhost`, `5432` | No | Postgres address |
| `GITMIRRORS_DATABASE_NAME`, `GITMIRRORS_DATABASE_USER` | `gitmirrors` | No | Database name and user |
| `GITMIRRORS_DATABASE_PASSWORD` | empty | Usually | Database password |
| `GITMIRRORS_SERVER_PORT` | `8080` | No | Listen port |
| `GITMIRRORS_SERVER_BASE_URL` | `http://localhost:8080` | No | Public URL for CSRF checks and email links; `https://` also makes cookies `Secure` |
| `GITMIRRORS_SERVER_TRUSTED_PROXIES` | empty | No | Comma-separated proxy IPs/CIDRs whose `X-Forwarded-For` is trusted |
| `GITMIRRORS_SECURITY_SESSION_SECRET`, `GITMIRRORS_SECURITY_CSRF_KEY` | empty | No | Reserved; the compose files still require a value |
| `GITMIRRORS_SECURITY_ALLOW_INSECURE_MASTER_KEY` | `false` | No | Start with a weak or placeholder key while you rotate it |
| `GITMIRRORS_SECURITY_ALLOW_PRIVATE_NETWORK_TARGETS` | `false` | No | Let webhooks reach private addresses, and clones reach loopback |
| `GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD` | empty | No | Initial `admin` password; random if unset |
| `GITMIRRORS_BOOTSTRAP_SHOW_PASSWORD` | `false` | No | Print the generated admin password once |
| `GITMIRRORS_WORKER_MAX_CONCURRENT` | `3` | No | Parallel clone and sync jobs |
| `GITMIRRORS_WORKER_CLONE_TIMEOUT` | `3600` | No | Clone timeout in seconds |
| `GITMIRRORS_MONITORING_METRICS_ENABLED` | `true` | No | Expose Prometheus metrics at `/metrics` |
| `GITMIRRORS_EMAIL_ENABLED` | `false` | No | Email admins when a sync fails; also set `GITMIRRORS_EMAIL_SMTP_HOST` |
| `GITMIRRORS_OAUTH_GITHUB_CLIENT_ID`, `GITMIRRORS_OAUTH_GITHUB_CLIENT_SECRET` | empty | No | GitHub sign-in (also `GITLAB`, `GOOGLE`); callback path `/api/v1/oauth/github/callback` |
| `GITMIRRORS_OAUTH_ALLOWED_EMAIL_DOMAINS` | empty | No | Domains allowed to self-register; empty allows any |
| `GITMIRRORS_OAUTH_AUTO_ACTIVATE` | `false` | No | Activate new OAuth accounts without an admin |

The compose files read shorter names from `.env` (`ENCRYPTION_KEY`, `TRUSTED_PROXIES`, `EMAIL_ENABLED`, `SMTP_*`, `OAUTH2_*`); see [`.env.example`](.env.example). Set `EMAIL_ENABLED=true` to send email; empty keeps `email.enabled` from `config.yaml`.

## Documentation

- [`config.example.yaml`](config.example.yaml): commented configuration file.
- [`examples/postman-collection.json`](examples/postman-collection.json): sample REST API requests under `/api/v1/`.
- [`deployments/caddy/Caddyfile`](deployments/caddy/Caddyfile): example reverse proxy configuration.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow and the [Code of Conduct](CODE_OF_CONDUCT.md). [Good first issues][gfi-link] are labeled when available.

<a href="https://github.com/arumes31/gitduppy/graphs/contributors"><img src="https://contrib.rocks/image?repo=arumes31/gitduppy" alt="Contributors"></a>

## Community and support

- Report bugs and request features in [GitHub Issues][issues-link].
- Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## Star history

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="https://api.star-history.com/svg?repos=arumes31/gitduppy&type=Date&theme=dark">
  <img src="https://api.star-history.com/svg?repos=arumes31/gitduppy&type=Date" width="600" alt="Star history chart">
</picture>

## License

GitDuppy is released under the [MIT License](LICENSE).

[go-shield]: https://img.shields.io/github/go-mod/go-version/arumes31/gitduppy?style=flat-square&labelColor=black&logo=go&logoColor=white
[ci-shield]: https://img.shields.io/github/actions/workflow/status/arumes31/gitduppy/build.yml?branch=main&style=flat-square&labelColor=black&logo=githubactions&label=CI
[ci-link]: https://github.com/arumes31/gitduppy/actions/workflows/build.yml
[license-shield]: https://img.shields.io/github/license/arumes31/gitduppy?style=flat-square&labelColor=black&logo=opensourceinitiative
[license-link]: LICENSE
[ghcr-shield]: https://img.shields.io/badge/ghcr.io-gitduppy-blue?style=flat-square&labelColor=black&logo=docker
[ghcr-link]: https://github.com/arumes31/gitduppy/pkgs/container/gitduppy
[stars-shield]: https://img.shields.io/github/stars/arumes31/gitduppy?style=flat-square&labelColor=black&logo=github
[stars-link]: https://github.com/arumes31/gitduppy
[gfi-link]: https://github.com/arumes31/gitduppy/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22
[issues-link]: https://github.com/arumes31/gitduppy/issues
