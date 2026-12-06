# Account server

Self-contained SQLite account and sync server for `gideoncox.com`. Runs on Node 22.5+ with zero external packages (`node:sqlite`, `node:crypto`, `node:http`).

## Local preview with live accounts

Start the server from the repository root with `--static .`:

```sh
node server/account-server.mjs --static .
```

Open `http://127.0.0.1:8767/`. In `--static` mode, `/assets/account.json` is served dynamically as `{"enabled":true,"apiBaseUrl":"/api"}` so the checked-in static configuration for GitHub Pages stays untouched while accounts, display names, settings, Hop, Typing, LMA, and Zed sync work locally.

## Standalone API deployment

Run behind HTTPS (for example at `https://api.gideoncox.com`) and point `assets/account.json` at that origin:

```sh
node server/account-server.mjs \
  --host 127.0.0.1 \
  --port 8780 \
  --db /var/lib/gideoncox-accounts/accounts.sqlite \
  --origin https://gideoncox.com \
  --prefix / \
  --secure-cookies
```

Then set `assets/account.json`:

```json
{
  "enabled": true,
  "apiBaseUrl": "https://api.gideoncox.com"
}
```

## Endpoints

- `POST /v1/account/register` — create an account (`email`, `password`, optional `display_name`).
- `POST /v1/account/login` — sign in with `email` and `password`.
- `POST /v1/account/session` — read active session, profile, and CSRF token.
- `POST /v1/account/logout` — revoke current session and clear cookie.
- `POST /v1/account/profile` — update `display_name` or change password (`current_password`, `new_password`).
- `POST /v1/account/sync` — read or write synced namespaces (`preferences`, `hop`, `typing`, `lma`, `zed`, `doodle`).
- `POST /v1/account/delete` — permanently delete the account after password confirmation.
- `POST /v1/account/library`, `/v1/account/license`, `/v1/account/downloads`, `GET /v1/download/<token>` — Frame purchases, licenses, and short-lived installer downloads.
- `POST /v1/account/verify`, `/v1/account/forgot-password`, `/v1/account/reset-password`, `/v1/account/resend-verification` — token flows ready for email delivery when `--require-verification` is enabled.
