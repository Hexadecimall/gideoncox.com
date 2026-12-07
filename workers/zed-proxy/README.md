# Cloudflare Worker Proxy for Browser Zed Sign-In & AI Providers

This zero-dependency Cloudflare Worker enables Chrome/Safari/Firefox on `https://gideoncox.com/editor/` to:

1. **Sign into Zed with GitHub (`zed.dev`)** and connect to **Zed Cloud (`cloud.zed.dev`)** models.
2. **Sign into subscription AI providers** directly inside Zed's **Settings → LLM Providers**:
   - **GitHub Copilot Chat** (GitHub Device Flow)
   - **ChatGPT Subscription** (OpenAI PKCE OAuth)
   - **SuperGrok** (xAI PKCE OAuth)
3. **One-click Sign in with GitHub OAuth** for cloning private repos, pushing, forking, and Pull Requests (optional, requires a GitHub OAuth App).

## Deploy in 2 minutes

```sh
cd workers/zed-proxy
npx wrangler login
npx wrangler deploy
```

Copy the deployed URL (for example `https://gideoncox-zed-proxy.<your-subdomain>.workers.dev` or a custom route like `https://auth.gideoncox.com`) and put it in `assets/zed-proxy.json`:

```json
{
  "proxyUrl": "https://auth.gideoncox.com"
}
```

You can also paste the Worker URL directly inside Zed's Sign-In dialog without redeploying the site.

## Optional: enable 1-click GitHub OAuth

Create a GitHub OAuth App at <https://github.com/settings/developers> with callback URL `https://<your-worker-host>/github/callback`, then set the secrets on the Worker:

```sh
npx wrangler secret put GITHUB_CLIENT_ID
npx wrangler secret put GITHUB_CLIENT_SECRET
```
