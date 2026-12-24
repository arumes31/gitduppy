<div align="center"><a name="readme-top"></a>
<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/banner-dark.svg">
  <img src=".github/assets/banner-light.svg" width="100%" alt="GitDuppy: mirror your Git repositories to a server you control">
</picture>

**Keep a self-hosted, scheduled mirror of your GitHub, GitLab and Git repositories.**

[Changelog](CHANGELOG.md) · [Releases][releases-link] · [Container image][ghcr-link] · [Security](SECURITY.md)

[![Release][release-shield]][releases-link]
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
  <img src=".github/assets/features-light.svg" width="100%" alt="Feature overview">
</picture>

- **Scheduled mirroring** of any Git URL, with per-repository schedules, manual sync and cancellable jobs.
- **GitHub metadata**: issues, pull requests, releases and wikis, not only the Git history.
- **Repository browser**: files, branches, tags, commit history and diffs in the web UI.
- **Accounts**: local users, GitHub/GitLab/Google OAuth, API keys, admin and user roles.
- **Operations**: audit log, health checks, Prometheus metrics, signed webhooks, backup export and import.
- **Security**: credentials encrypted with AES-256-GCM, origin-based CSRF checks, SSRF guards and rate limiting.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset=".github/assets/how-it-works-dark.svg">
  <img src=".github/assets/how-it-works-light.svg" width="100%" alt="Add a repository, schedule it, mirror it, browse and serve it">
</picture>

Register a URL in the web UI or API. Workers keep a mirror on your disk; Postgres stores schedules, metadata and audit history. [Try the first sync](#quick-start).

## Quick start

```bash
git clone https://github.com/arumes31/gitduppy.git && cd gitduppy && cp config.example.yaml config.yaml
printf 'ENCRYPTION_KEY=%s\nSESSION_SECRET=%s\nCSRF_KEY=%s\nBOOTSTRAP_ADMIN_PASSWORD=%s\n' "$(openssl rand -hex 32)" "$(openssl rand -hex 16)" "$(openssl rand -hex 16)" "$(openssl rand -hex 12)" > .env
docker compose -f docker-compose.ghcr.yml up -d
```

Open <http://localhost:7659> and sign in as `admin@gitmirrors.local` using the bootstrap password in `.env`; change it after the first login. For a first sync, add a small public Git repository you control, trigger **Sync**, then check the job result and browse the mirrored commits.

## Installation

<details open>
<summary><b>Docker (GHCR)</b></summary>

Shortened from [`docker-compose.ghcr.yml`](docker-compose.ghcr.yml); the full file adds SMTP, OAuth, hardening options and a pinned Postgres digest. Secrets come from `.env`:

```yaml
services:
  gitduppy:
    image: ghcr.io/arumes31/gitduppy:latest   # pin a version tag in production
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
    healthcheck:
      test: ["CMD", "wget", "--quiet", "--tries=1", "--spider", "http://localhost:8080/api/v1/health"]
      interval: 30s
    restart: unless-stopped

  postgres:
    image: postgres:16-alpine
    environment:
      - POSTGRES_DB=gitduppy
      - POSTGRES_USER=gitduppy
      - POSTGRES_PASSWORD=${POSTGRES_PASSWORD:-gitduppy}
    volumes:
      - ./data/postgres:/var/lib/postgresql/data
    healthcheck:
      test: ["CMD-SHELL", "pg_isready -U gitduppy -d gitduppy"]
      interval: 10s
    restart: unless-stopped
```

To use an existing Postgres server, run the image alone:

```bash
docker run -d --name gitduppy -p 7659:8080 --restart unless-stopped \
  -e GITMIRRORS_DATABASE_HOST=db.example.internal -e GITMIRRORS_DATABASE_NAME=gitduppy \
  -e GITMIRRORS_DATABASE_USER=gitduppy -e GITMIRRORS_DATABASE_PASSWORD=change-me \
  -e GITMIRRORS_SECURITY_MASTER_KEY="$(openssl rand -hex 32)" \
  -v gitduppy-storage:/app/storage ghcr.io/arumes31/gitduppy:latest
```

Keep the master key: stored credentials cannot be decrypted with a different one.

**Tags** published by [`docker-build.yml`](.github/workflows/docker-build.yml):

| Tag | Source |
| :--- | :--- |
| `latest`, `dev`, `main` | Every push to `main` |
| `X.Y.Z`, `X.Y` | Git tags `vX.Y.Z` |
| `prod` | Version tags and published releases |
| `dev-<short sha>`, `<full sha>` | Every build |

**Architectures:** `linux/amd64`, `linux/arm64`.

**Update:** back up `./data` (repos, keys, backups and Postgres) first, then run:

```bash
docker compose -f docker-compose.ghcr.yml pull && docker compose -f docker-compose.ghcr.yml up -d
```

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
export GITMIRRORS_SECURITY_MASTER_KEY="$(openssl rand -hex 32)"
./bin/gitduppy
```

`make help` lists the test, lint and Docker targets. Prebuilt binaries are attached to each [release][releases-link].
</details>

<details>
<summary><b>Production with Caddy</b></summary>

[`docker-compose.prod.yml`](docker-compose.prod.yml) builds the image with a read-only root filesystem and a [Caddy](deployments/caddy/Caddyfile) reverse proxy. Set `SERVER_BASE_URL` to your public URL and `TRUSTED_PROXIES` to the proxy address.

</details>

## Configuration

Settings come from `config.yaml` (see [`config.example.yaml`](config.example.yaml)) or from environment variables. A variable is `GITMIRRORS_` plus the YAML path in upper case, with dots as underscores: `security.master_key` becomes `GITMIRRORS_SECURITY_MASTER_KEY`.

| Variable | Default | Required | Description |
| :--- | :--- | :---: | :--- |
| `GITMIRRORS_SECURITY_MASTER_KEY` | none | Yes | AES-256 key for stored credentials: 32 characters or 64 hex characters |
| `GITMIRRORS_DATABASE_HOST` | `localhost` | Yes | Postgres host |
| `GITMIRRORS_DATABASE_PORT` | `5432` | No | Postgres port |
| `GITMIRRORS_DATABASE_NAME` | `gitmirrors` | No | Database name |
| `GITMIRRORS_DATABASE_USER` | `gitmirrors` | No | Database user |
| `GITMIRRORS_DATABASE_PASSWORD` | empty | Yes | Database password |
| `GITMIRRORS_SERVER_PORT` | `8080` | No | Listen port |
| `GITMIRRORS_SERVER_BASE_URL` | `http://localhost:8080` | No | Public URL; used for CSRF origin checks |
| `GITMIRRORS_SERVER_TRUSTED_PROXIES` | empty | No | Comma-separated proxy IPs/CIDRs whose `X-Forwarded-For` is trusted |
| `GITMIRRORS_SECURITY_SESSION_SECRET` | empty | No | 32 characters; reserved |
| `GITMIRRORS_SECURITY_CSRF_KEY` | empty | No | 32 characters; reserved |
| `GITMIRRORS_SECURITY_ALLOW_INSECURE_MASTER_KEY` | `false` | No | Start with a weak or placeholder key while you rotate it |
| `GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD` | empty | No | Initial `admin` password; random if unset |
| `GITMIRRORS_BOOTSTRAP_SHOW_PASSWORD` | `false` | No | Print the generated admin password once |
| `GITMIRRORS_WORKER_MAX_CONCURRENT` | `3` | No | Parallel clone and sync jobs |
| `GITMIRRORS_WORKER_CLONE_TIMEOUT` | `3600` | No | Clone timeout in seconds |
| `GITMIRRORS_MONITORING_METRICS_ENABLED` | `true` | No | Expose Prometheus metrics at `/metrics` |
| `GITMIRRORS_EMAIL_SMTP_HOST` | empty | No | SMTP server for notifications |
| `GITMIRRORS_OAUTH_GITHUB_CLIENT_ID` / `_SECRET` | empty | No | GitHub sign-in (also `GITLAB`, `GOOGLE`) |
| `GITMIRRORS_OAUTH_ALLOWED_EMAIL_DOMAINS` | empty | No | Domains allowed to self-register; empty allows any |
| `GITMIRRORS_OAUTH_AUTO_ACTIVATE` | `false` | No | Activate new OAuth accounts without an admin |

The compose files read shorter names from `.env` (`ENCRYPTION_KEY`, `TRUSTED_PROXIES`, `SMTP_*`, `OAUTH2_*`); see [`.env.example`](.env.example).

## Documentation

- [`config.example.yaml`](config.example.yaml): every configuration key with comments.
- [`examples/postman-collection.json`](examples/postman-collection.json): REST API requests under `/api/v1/`.
- [`deployments/caddy/Caddyfile`](deployments/caddy/Caddyfile): reverse proxy setup.
- [`CHANGELOG.md`](CHANGELOG.md): release notes.

## Contributing

Read [CONTRIBUTING.md](CONTRIBUTING.md) for the workflow. Look for [good first issues][gfi-link] to start.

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

<p align="right"><a href="#readme-top">Back to top</a></p>

[release-shield]: https://img.shields.io/github/v/release/arumes31/gitduppy?style=flat-square&labelColor=black&logo=github
[releases-link]: https://github.com/arumes31/gitduppy/releases
[ci-shield]: https://img.shields.io/github/actions/workflow/status/arumes31/gitduppy/build.yml?branch=main&style=flat-square&labelColor=black&logo=githubactions&label=CI
[ci-link]: https://github.com/arumes31/gitduppy/actions/workflows/build.yml
[license-shield]: https://img.shields.io/github/license/arumes31/gitduppy?style=flat-square&labelColor=black&logo=opensourceinitiative
[license-link]: LICENSE
[ghcr-shield]: https://img.shields.io/badge/ghcr.io-gitduppy-blue?style=flat-square&labelColor=black&logo=docker
[ghcr-link]: https://github.com/arumes31/gitduppy/pkgs/container/gitduppy
[stars-shield]: https://img.shields.io/github/stars/arumes31/gitduppy?style=flat-square&labelColor=black&logo=github
[stars-link]: https://github.com/arumes31/gitduppy/stargazers
[gfi-link]: https://github.com/arumes31/gitduppy/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22
[issues-link]: https://github.com/arumes31/gitduppy/issues
