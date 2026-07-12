# Gemini Key Proxy (Cloudflare Worker)

This tiny server keeps your real Gemini API key out of the browser. Your app
now talks to this Worker instead of Google directly for anything that needs
the key.

## What it does

- `POST /token` → mints a short-lived (30 min), single-use Gemini **ephemeral
  token**, locked to your Live API model. Your React app uses this token
  instead of a raw key when starting a voice session.
- `POST /exercises` → proxies the one-shot "generate practice exercises" call.

Your real key (`GEMINI_API_KEY`) lives only as a Worker **secret** — it is
never sent to the browser and never appears in your GitHub repo.

## One-time setup

1. Install Wrangler (Cloudflare's CLI), if you don't have it:
   ```
   npm install -g wrangler
   ```

2. Log in (opens a browser window):
   ```
   wrangler login
   ```

3. From this `cloudflare-worker` folder, set your real key as a secret
   (it will prompt you to paste it — this does NOT get committed anywhere):
   ```
   wrangler secret put GEMINI_API_KEY
   ```

4. **Edit `worker.js`** — update the `ALLOWED_ORIGIN` constant near the top
   to match your GitHub Pages URL exactly:
   ```js
   const ALLOWED_ORIGIN = "https://ommishra-1970.github.io";
   ```

5. Deploy:
   ```
   wrangler deploy
   ```

   This prints a URL like:
   ```
   https://om-s-english-gemini-proxy.YOUR-SUBDOMAIN.workers.dev
   ```

6. **Copy that URL** and paste it into `src/App.tsx` in the main project,
   replacing the placeholder:
   ```ts
   const PROXY_URL = "https://om-s-english-gemini-proxy.YOUR-SUBDOMAIN.workers.dev";
   ```

7. Rebuild and redeploy your site as usual:
   ```
   npm run deploy
   ```

## Cost

Cloudflare Workers free tier includes 100,000 requests/day — more than
enough for a personal project like this.

## Updating the key later

If you ever need to rotate your Gemini key, you don't need to touch GitHub
or rebuild the site — just run `wrangler secret put GEMINI_API_KEY` again
with the new value.
