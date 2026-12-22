# Security Policy

## Reporting a vulnerability

Please **do not** open a public issue for security problems. Use GitHub's private
vulnerability reporting on this repository: **Security → Report a vulnerability**
(Security Advisories). Include reproduction steps and impact, and never paste real
tokens, phone numbers, or chat content.

## Scope and security model

- This project is a single-user, local-first gateway. `outbox.jsonl` / `inbox.jsonl`
  are unauthenticated local files; only give the data directory write access to the
  user running the hub.
- The outbound gate allows only `origin` values `hub`, `watchdog`, and `gateway`.
- Adapter and account paths are validated against environment trust anchors
  (`WECHAT_HUB_API_JS`, `WECHAT_HUB_ACCOUNT_DIR`).
- Secrets are never written to logs, state files, or alerts; runtime redaction is
  applied to all logged/output strings.

Read [docs/security.md](docs/security.md) for the full threat model and operational
guidance (log rotation, plaintext message files, prompt-injection considerations).
