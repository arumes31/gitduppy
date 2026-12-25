# Security Policy

## Reporting a vulnerability

If you discover a security vulnerability in GitDuppy, please report it privately
so it can be fixed before public disclosure.

- **Do not** open a public GitHub issue for security problems.
- Use GitHub's private
  [Report a vulnerability](https://github.com/arumes31/gitduppy/security/advisories/new)
  form for this repository.
- Include a description, reproduction steps, affected version/commit, and the
  potential impact.

We aim to acknowledge reports within a few business days and to keep you updated
as we investigate and remediate.

## Supported versions

Security fixes are applied to `main` and the `latest` container image. Older
builds are not maintained.

## Handling of secrets

GitDuppy is designed to keep sensitive material protected:

- Repository credentials and webhook secrets are encrypted at rest with
  AES-256-GCM using the configured master key.
- Administrator passwords are stored only as bcrypt hashes.
- The initial admin password is never written to logs unless an operator
  explicitly opts in for a one-time display.
- Session cookies are `HttpOnly`, `SameSite=Lax`, and `Secure` over HTTPS.

## Hardening recommendations

- Run behind TLS (directly or via the provided Caddy reverse proxy).
- Provide a strong, unique `GITMIRRORS_SECURITY_MASTER_KEY` and store it
  separately from your backups.
- Give accounts only to people who may read every mirror: any signed-in user can
  browse all of them, including private repositories imported from GitHub.
- Supply `GITMIRRORS_BOOTSTRAP_ADMIN_PASSWORD` and change it immediately after
  first login.
- Restrict network exposure of the PostgreSQL instance.
