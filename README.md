# Support Agent

An embeddable, **vendor-neutral** AI customer-support bot that runs on a single Cloudflare Worker and fits the Workers **free tier**.
It answers customers over a **web chat widget**, **email** (Cloudflare Email Routing), **Slack** and a plain **HTTP API**, grounds every answer in your
own knowledge base (RAG) with inline citations, and hands off to a human in Slack when it should.

No model vendor is built in. You plug in any chat and embedding provider from the admin panel: anything OpenAI-compatible works out of the box,
and non-standard APIs work through a small request/response template.

| Admin panel | Widget on a host page |
| --- | --- |
| ![Admin panel, Conversations](docs/admin.png) | ![Widget with a streamed, cited answer](docs/widget.png) |

---

## Features

**Channels**
- **Web widget**: vanilla TypeScript, Shadow DOM, about **8.3 KB gzipped** (2.8 KB loader + 5.5 KB panel, lazy-loaded on first open; the build fails above 50 KB).
  Custom colour, logo, title, position (4 corners) and welcome text; light/dark/auto theme that **follows the host page** (`class="dark"`, `data-theme`, `data-bs-theme`, `color-scheme`);
  responsive (full screen on phones); **GDPR consent** before anything is stored on the device; streamed answers with source links; "Talk to a human".
- **Email**: the Worker's `email()` handler answers mail routed by Cloudflare Email Routing, replying with `Re: <subject>`, correct `In-Reply-To`/`References`, quoted text stripped,
  and loop protection (never answers bounces, `Auto-Submitted`, mailing lists or no-reply senders). Each email thread is logged like any other conversation.
- **Slack**: human handoff posts a transcript summary to a channel; customer messages are relayed into the Slack thread, and agents' thread replies go back to the customer
  (widget polls, email replies). Internal team support: `@mention` the bot and it answers from the KB in-thread. Incoming-webhook mode for notify-only setups.
- **API**: OpenAI-style `/v1/chat/completions` (streaming SSE or JSON), embeddings, documents, search, threads, handoff.

**Neutral model layer**
- Any number of chat and embedding providers per tenant: name, endpoint, API key, model, dimensions, params.
- `format: openai-compatible` or `format: custom` with a JSON request template + JSON paths for the answer / stream delta / vectors (SSE, NDJSON or plain JSON).
- API keys are **encrypted with AES-GCM** in D1, or kept as `${ENV_NAME}` references resolved from Worker secrets at call time. The admin panel only ever shows them masked.
- **Fallback chain**: chat models are tried in priority order (put the cheap one first); a failing provider falls through to the next.
- "Test" buttons for each provider, including unsaved drafts.

**Knowledge base and RAG**
- Upload Markdown, plain text, HTML or PDF (text layer extracted) through the admin panel or `POST /v1/documents`. Originals and extracted text go to R2.
- Automatic chunking (size/overlap per tenant), **batched** embedding, semantic search with relevance scores and a similarity threshold, top-k context injection with `[1]`-style citations.
- **Version control**: every update is a new version; roll back (copies the old version forward) and re-index at any time.
- Vector store per tenant: **Cloudflare Vectorize** (namespace = tenant id), **Pinecone** (host + namespace per tenant), or an **in-D1** brute-force store for small KBs and local dev.
- Large uploads are embedded in the background by a 1-minute cron in small batches, so each invocation stays inside the free plan's 50-subrequest limit.

**Conversations**
- Threads with multi-turn memory (configurable history length), stored in D1.
- Per-message **sentiment** (built-in lexicon, or ask the LLM), optional auto-handoff below a threshold.
- Handoff, agent replies from the admin panel (mirrored to Slack), resume bot.
- Export all or one conversation as **JSON or CSV**.

**Operations**
- Multi-tenant: one deployment serves many tenants, each with its own keys, models, KB, widget and integrations.
- Tenant API keys are stored as SHA-256 hashes; `sa_sk_…` secret keys (full API) and `sa_pk_…` publishable widget keys (chat/threads/handoff only, optional allowed-origins list).
- D1-backed rate limiting per key (separate widget limit).
- Response cache (Cache API) for repeated questions, KB document/chunk limits, subrequest budget per invocation.
- Admin auth by `ADMIN_TOKEN` and/or **Cloudflare Access** (JWT verified against your team's certs).
- Dashboard with message volume, cache hits and sentiment mix. Optional **Sentry** error reporting (no SDK). Workers observability on.
- Whole tenant config **exportable/importable as YAML** (secrets masked, `${ENV}` references kept).
- Admin panel in English and 正體中文, light/dark.

---

## Architecture

```
            ┌───────────── Cloudflare Worker (src/index.ts) ──────────────┐
 widget ──▶ │ /v1/*  auth (hashed keys) · rate limit · RAG chat · docs     │──▶ your chat LLM(s)   (fallback chain)
 API    ──▶ │ /config/{tenant}  public widget settings                     │──▶ your embedding model
 Slack  ──▶ │ /slack/events/{tenant}  signed Events API                    │──▶ Slack Web API / webhook
 email  ──▶ │ email()  Email Routing → KB answer → message.reply()         │──▶ Pinecone (optional)
 admin  ──▶ │ /admin/api/*  ADMIN_TOKEN or Cloudflare Access               │
            │ scheduled()  every minute: embed pending chunks, prune       │
            │ static assets: /widget/v1.js, /admin/, /demo.html            │
            └──────┬──────────────┬───────────────┬────────────────────────┘
                   D1             R2              Vectorize (or Pinecone / in-D1)
       tenants, keys, models,  original uploads,  one index, namespace per tenant
       docs, versions, chunks, extracted text
       threads, messages,
       rate limits
```

| Path | What |
| --- | --- |
| `src/` | Worker: routing (`routes/`), auth, providers (`providers/`), KB (`kb/`), chat/RAG (`chat/`), email, Slack, handoff, YAML config |
| `widget/src/` | Embeddable widget: `loader.ts` (tiny, always loaded) and `panel.ts` (lazy) |
| `admin/src/` | Admin panel (React + Vite): Dashboard, Models, Knowledge Base, Conversations, Widget (live preview + embed code), Settings |
| `migrations/` | D1 schema |
| `public/` | Static assets served by the Worker (`admin/` and `widget/*.js` are build output) |
| `tests/` | Unit tests (vitest), end-to-end smoke test, mock upstreams, screenshot script |

The admin panel and widget are served by the same Worker as static assets, so there is one thing to deploy. You can also host `public/` on Cloudflare Pages
and point it at the Worker; the API sends CORS headers for `/v1/*` and `/config/*`.

---

## Deploy (free tier)

Requirements: a Cloudflare account, Node 20+, and an API key for at least one OpenAI-compatible chat model and one embedding model.

```sh
git clone <this repo> support-agent && cd support-agent
npm ci
npx wrangler login
```

### 1. D1 database

```sh
npx wrangler d1 create support-agent
```

Paste the printed `database_id` into `wrangler.jsonc` (`d1_databases[0].database_id`), then apply the schema:

```sh
npm run db:migrate        # = wrangler d1 migrations apply support-agent --remote
```

### 2. Vectorize index

The index dimension **must equal your embedding model's output dimensions** and cannot be changed later.

```sh
# examples: text-embedding-3-small = 1536, bge-small / all-MiniLM-L6-v2 = 384, nomic-embed-text = 768
npx wrangler vectorize create support-agent --dimensions=1536 --metric=cosine
```

- One index serves every tenant; each tenant's vectors live in their own **namespace = tenant id**, and queries are scoped to it.
  All tenants on one index therefore need embedding models with the **same** dimensions. A tenant with a different model can use Pinecone or the in-D1 store (`vector.backend`).
- Smaller embedding models stretch the free tier: storage is counted in dimensions (see the budget table).
- No Vectorize? Delete the `vectorize` block in `wrangler.jsonc`; the in-D1 store is used automatically (fine for a few thousand chunks).
- **Pinecone** instead: create an index with matching dimensions, then set per tenant in the admin panel (Settings) `vector.backend: pinecone`, `vector.pinecone_host`
  (the index host URL), an optional `vector.pinecone_namespace` (defaults to the tenant id) and the Pinecone API key (stored encrypted).

### 3. R2 bucket

```sh
npx wrangler r2 bucket create support-agent-docs
```

### 4. Secrets

```sh
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY   # required: encrypts provider/Slack/Pinecone keys in D1. Never change it after first use.
openssl rand -hex 24    | npx wrangler secret put ADMIN_TOKEN      # admin panel login (optional if you use Cloudflare Access)
npx wrangler secret put OPENAI_API_KEY                              # any provider key you want to reference as ${OPENAI_API_KEY}
npx wrangler secret put SENTRY_DSN                                  # optional
```

Keep a copy of `ENCRYPTION_KEY`: without it, saved provider keys cannot be decrypted.

### 5. Deploy

```sh
npx wrangler deploy        # runs `npm run build:ui` first (widget + admin panel)
```

Open `https://support-agent.<your-subdomain>.workers.dev/admin/`, sign in with `ADMIN_TOKEN`, then:

1. **Create a tenant** (e.g. `acme-corp`). Copy the secret key (`sa_sk_…`) and widget key (`sa_pk_…`); they are shown once.
2. **Models**: add a chat model and an embedding model (endpoint such as `https://api.openai.com/v1`, key as `${OPENAI_API_KEY}`, dimensions matching your Vectorize index). Press **Test**.
   Add a cheaper chat model above a stronger one for the fallback chain.
3. **Knowledge Base**: upload your FAQs and help articles, then try a search.
4. **Widget**: adjust the look in the live preview and copy the embed snippet.

### 6. Email Routing (optional)

1. In the Cloudflare dashboard, your domain → **Email** → **Email Routing**: enable it (it adds the MX/SPF records).
2. **Routing rules** → create a custom address such as `support@yourdomain.com` → action **Send to a Worker** → `support-agent`.
3. In the admin panel → Settings → Email, add `support@yourdomain.com` to `email.addresses` so mail to it maps to the tenant
   (or set `DEFAULT_TENANT`; with a single tenant it is used automatically).

Replies go out with `message.reply()`, so they come from the address the customer wrote to. Cloudflare only lets a Worker reply to messages that passed DMARC.

### 7. Slack (optional)

1. <https://api.slack.com/apps> → **Create New App** → From scratch.
2. **OAuth & Permissions** → Bot Token Scopes: `chat:write`, `app_mentions:read`, `channels:history` (plus `groups:history` for private channels). Install to the workspace and copy the **Bot User OAuth Token** (`xoxb-…`).
3. **Basic Information** → copy the **Signing Secret**.
4. **Event Subscriptions** → enable, Request URL: `https://<your-worker-host>/slack/events/<tenant-id>` (it answers the `url_verification` challenge).
   Subscribe to bot events `app_mention` and `message.channels` (and `message.groups` for private channels).
5. Invite the bot to your support channel (`/invite @YourBot`) and copy the channel ID.
6. Admin panel → Settings → Slack: mode **bot**, channel ID, bot token, signing secret → **Send test message**.

Notify-only alternative: mode **webhook** with an Incoming Webhook URL (no replies from Slack back to the customer).

### 8. Cloudflare Access (optional)

Protect the admin panel with SSO instead of, or in addition to, `ADMIN_TOKEN`:

1. Zero Trust → **Access** → Applications → **Self-hosted**, domain `<your-host>`, path `/admin` (this covers `/admin/api/*` too). Add a policy (e.g. your email domain).
2. Copy the application **AUD** tag.
3. Set the vars in `wrangler.jsonc` and redeploy:
   ```jsonc
   "ACCESS_TEAM_DOMAIN": "yourteam.cloudflareaccess.com",
   "ACCESS_AUD": "<aud tag>"
   ```

The Worker verifies the `Cf-Access-Jwt-Assertion` header (or `CF_Authorization` cookie) against `https://<team>/cdn-cgi/access/certs`.

### 9. Custom domain

Workers & Pages → `support-agent` → **Settings → Domains & Routes → Add → Custom domain** (e.g. `support.yourdomain.com`). Cloudflare issues the SSL certificate.
Or add it in `wrangler.jsonc`:

```jsonc
"routes": [{ "pattern": "support.yourdomain.com", "custom_domain": true }]
```

Update the Slack Request URL and widget snippet to the new host.

---

## Embed the widget

```html
<script
  src="https://support.yourdomain.com/widget/v1.js"
  data-api-key="sa_pk_..."
  data-tenant="acme-corp"
  data-theme="auto"
  data-position="bottom-right"
  data-welcome="Hello! Need help with our products?"
  data-configuration="https://support.yourdomain.com/config/acme-corp"
  async></script>
```

- `data-configuration` loads the tenant's widget settings (colour, logo, title, consent, handoff…) from the admin panel; explicit `data-*` attributes win over it.
- Other attributes: `data-primary-color`, `data-logo`, `data-title`, `data-lang` (`en`, `zh-TW`), `data-handoff="false"`, and `data-consent="granted"` when your own cookie banner already obtained consent.
- JavaScript API: `SupportAgent.open()`, `SupportAgent.close()`, `SupportAgent.toggle()`, `SupportAgent.setConsent(true|false)` (wire it to your consent manager).
- Use a **widget key** (`sa_pk_`) in pages, never a secret key. Restrict it with `widget.allowed_origins`.
- Without consent the conversation lives only in memory and ends when the visitor leaves; with consent the thread id is kept in `localStorage`.

---

## API

All `/v1` calls take `Authorization: Bearer <tenant key>`. Errors are `{ "error": { "message", "type" } }`.

| Method & path | Key | Purpose |
| --- | --- | --- |
| `POST /v1/chat/completions` | sk, pk | RAG chat. OpenAI-style body `{messages, tenant_id?, stream?, thread_id?, user?}` |
| `POST /v1/embeddings` | sk | `{input}` → OpenAI-shaped vectors from the tenant's embedding model |
| `POST /v1/documents` | sk | Upload + index: JSON `{title, content, content_type?, source?}`, multipart `file`, or a raw body (`?title=`) |
| `GET /v1/documents` | sk | List documents |
| `GET/PUT/DELETE /v1/documents/{id}` | sk | Read, update (new version), delete |
| `GET /v1/documents/{id}/versions`, `POST …/rollback`, `POST …/reindex` | sk | Version control |
| `POST /v1/search` | sk | `{query}` → ranked chunks with scores |
| `POST /v1/threads`, `GET /v1/threads/{id}` | sk, pk | Create / read a conversation |
| `GET /v1/threads/{id}/messages?after=<id>` | sk, pk | New messages since a message (agent replies) |
| `POST /v1/handoff` | sk, pk | `{thread_id, reason?}` → hand the thread to a human |
| `GET /config/{tenant}` | none | Public widget settings |
| `POST /slack/events/{tenant}` | Slack signature | Slack Events API |
| `GET /health` | none | Liveness |

```sh
H="https://support.yourdomain.com"; K="sa_sk_..."

# Upload a help article
curl -s $H/v1/documents -H "Authorization: Bearer $K" -H 'content-type: application/json' \
  -d '{"title":"Returns policy","content":"# Returns\nWe accept returns within 30 days...","source":"https://help.acme.com/returns"}'

# Upload a PDF
curl -s "$H/v1/documents?title=Hub%20manual" -H "Authorization: Bearer $K" -H 'content-type: application/pdf' --data-binary @manual.pdf

# Ask (JSON)
curl -s $H/v1/chat/completions -H "Authorization: Bearer $K" -H 'content-type: application/json' \
  -d '{"tenant_id":"acme-corp","messages":[{"role":"user","content":"How long do I have to return an item?"}]}'
# → {"id":"…","object":"chat.completion","model":"…","thread_id":"thr_…",
#    "choices":[{"index":0,"message":{"role":"assistant","content":"You can return unused items within 30 days [1]."},"finish_reason":"stop"}],
#    "citations":[{"index":1,"document_id":"doc_…","title":"Returns policy","source":"https://help.acme.com/returns","score":0.82,"snippet":"…"}]}

# Ask (streamed, OpenAI-style SSE; the first chunk carries thread_id and citations, then `data: [DONE]`)
curl -N $H/v1/chat/completions -H "Authorization: Bearer $K" -H 'content-type: application/json' \
  -d '{"messages":[{"role":"user","content":"Is there a warranty?"}],"stream":true}'

# Continue the thread, then hand off
curl -s $H/v1/chat/completions -H "Authorization: Bearer $K" -H 'content-type: application/json' \
  -d '{"thread_id":"thr_…","messages":[{"role":"user","content":"Does it cover water damage?"}]}'
curl -s $H/v1/handoff -H "Authorization: Bearer $K" -H 'content-type: application/json' -d '{"thread_id":"thr_…","reason":"wants a refund"}'
```

The response header `x-sa-cache: HIT|MISS` shows whether the answer came from the response cache.

**Admin API** (`/admin/api`, `Authorization: Bearer $ADMIN_TOKEN` or Access): tenants, keys, models (+ test), documents, search, threads (reply, handoff, status),
`GET /tenants/{t}/export?format=json|csv[&thread=]`, `GET /tenants/{t}/stats`, `GET /tenants/{t}/config.yaml`, `POST /config/validate`, `POST /config/import`.

---

## YAML config

Export from the admin panel (Settings → Download YAML) or `GET /admin/api/tenants/{t}/config.yaml`; import with Settings → Import or `POST /admin/api/config/import`.
Secrets are exported masked; `${ENV}` references are kept as they are.

```yaml
tenant:
  id: acme-corp                 # lowercase letters, digits, dashes
  name: Acme Corp
  api_key: ${ACME_API_KEY}      # optional on import: a secret key to register for the tenant (${NAME} is read from Worker secrets)

chat_models:                    # tried in this order (fallback chain)
  - name: cheap
    type: chat
    endpoint: https://api.example.com/v1
    api_key: ${CHEAP_KEY}       # ${NAME} = Worker secret, or a literal key (stored encrypted)
    model: small-model
    format: openai-compatible
  - name: strong
    type: chat
    endpoint: https://api.openai.com/v1
    api_key: ${OPENAI_API_KEY}
    model: gpt-4o-mini
    format: openai-compatible
    params: { temperature: 0.2 }
  - name: odd-api               # a non-standard API
    type: chat
    endpoint: https://llm.internal/generate
    api_key: ${ODD_KEY}
    model: odd-1
    format: custom
    schema:
      request_template: { prompt: "{{prompt}}", instructions: "{{system}}", model: "{{model}}", stream: true }
      headers: { x-api-key: "{{api_key}}" }
      stream_format: ndjson     # auto | sse | ndjson | json
      stream_path: token.text   # text delta in each streamed event
      response_path: output.text

embedding_models:
  - name: embed
    type: embedding
    endpoint: https://api.openai.com/v1
    api_key: ${OPENAI_API_KEY}
    model: text-embedding-3-small
    dimensions: 1536            # must match the Vectorize index
    format: openai-compatible
    params: { batch_size: 64 }

knowledge_base:
  chunk_size: 1000
  chunk_overlap: 200
  similarity_threshold: 0.75
  max_context_documents: 5
  max_documents: 200            # cost guard
  max_chunks: 5000              # cost guard (= vectors)

widget:
  position: bottom-right        # bottom-left | top-right | top-left
  primary_color: "#3b82f6"
  logo_url: https://acme.com/logo.svg
  welcome_message: Hi! How can I help you today?
  title: Acme Support
  theme: auto                   # light | dark | auto (follows the host page)
  require_consent: true
  handoff_enabled: true
  allowed_origins: [https://acme.com]
  language: auto                # en | zh-TW

# Optional extension sections (same keys as the admin panel's Settings)
chat:
  system_prompt: You are Acme's friendly support assistant...
  temperature: 0.2
  max_tokens: 800
  history_messages: 12
  cache_ttl: 3600               # seconds, 0 = off
  sentiment: lexicon            # lexicon | llm | off
  auto_handoff_sentiment: -0.6  # null = never
rate_limit: { per_minute: 60, widget_per_minute: 20 }
vector: { backend: auto, pinecone_host: "", pinecone_namespace: "" }   # auto | vectorize | pinecone | d1
slack: { mode: bot, channel: C0123456789, answer_mentions: true }      # off | webhook | bot
email: { enabled: true, addresses: [support@acme.com], from_name: Acme Support, signature: "" }
```

Custom-format placeholders for chat: `{{prompt}}` (last user message), `{{system}}`, `{{messages}}` (OpenAI-style array), `{{messages_no_system}}`, `{{messages_text}}`
(one string), `{{model}}`, `{{api_key}}`, `{{temperature}}`, `{{max_tokens}}`, `{{stream}}`; for embeddings: `{{input}}` (array of texts), `{{input_first}}`, `{{dimensions}}`,
`{{model}}`, `{{api_key}}`. Placeholders also work in the endpoint URL. A value that is exactly `"{{x}}"` is replaced by the raw value (array, number). Paths use dots and `[n]`/`[*]`
(e.g. `data[*].embedding`). When no `headers` are given, `Authorization: Bearer {{api_key}}` is sent.

---

## Free-tier budget

Cloudflare free-plan limits at the time of writing (check the current pricing pages before relying on them):

| Resource | Free allowance | What uses it | Rough capacity |
| --- | --- | --- | --- |
| Workers requests | 100,000 / day | every API call, widget load, poll, Slack event, email | ~10–20k customer messages/day (each message ≈ 1 chat request + a few polls) |
| Workers CPU | 10 ms / invocation | parsing, chunking, vector math (I/O waiting doesn't count) | in-D1 vector search suits a few thousand chunks; use Vectorize beyond that |
| Subrequests | 50 / invocation | LLM, embeddings, Slack, Pinecone calls | capped by `SUBREQUEST_BUDGET` (45); big uploads are embedded by the cron |
| Cron triggers | included | `* * * * *` background embedding + pruning | 1,440 invocations/day |
| D1 | 5 GB, 5M rows read / day, 100k rows written / day | tenants, docs, chunks, threads, messages, rate limits | ~10k+ messages/day (each message writes a handful of rows) |
| R2 | 10 GB, 1M Class A + 10M Class B ops / month | original uploads + extracted text | thousands of documents |
| Vectorize | 5M stored dimensions, 30M queried dimensions / month | one vector per chunk | ~3,200 chunks at 1536 dims, ~13,000 at 384 dims; ~20k queries/month at 1536 dims, ~78k at 384 |
| Cache API | free | repeated-question cache | cache hits use no LLM call and no vector query |
| Email Routing | free | inbound support mail | one Worker invocation per email |
| Static assets | free, unlimited requests | widget JS, admin panel | not counted against Worker requests |

Cost levers built in: response cache, model fallback (cheap first), per-tenant `max_documents`/`max_chunks`, batched embedding (`params.batch_size`), small embedding models
(fewer stored and queried dimensions), widget-key rate limits, and the in-D1 vector store for small knowledge bases. LLM and embedding usage is billed by your providers.

---

## Local development and tests

```sh
npm ci
cp .dev.vars.example .dev.vars           # ENCRYPTION_KEY, ADMIN_TOKEN=local-admin-token, MOCK_LLM_KEY
npm run db:migrate:local
npm run dev                              # builds UI, wrangler dev on http://127.0.0.1:8787 (wrangler.local.jsonc)
```

`wrangler.local.jsonc` is the same Worker without the Vectorize binding (Vectorize has no local simulator), so the in-D1 vector store is used, and with
`ENABLE_TEST_ROUTES=true` for the smoke test. Admin panel: <http://127.0.0.1:8787/admin/> (token `local-admin-token`); demo host page: `/demo.html?key=sa_pk_…&tenant=…&open=1`.
`node tests/mock-server.mjs` starts mock upstreams on port 8799 (OpenAI-compatible chat + 64-dim embeddings at `http://127.0.0.1:8799/llm/v1`, a failing model, a custom NDJSON API, Slack).

| Command | What it checks |
| --- | --- |
| `npm run check` | TypeScript for the Worker, widget and admin panel |
| `npm test` | 72 vitest unit tests (chunking, PDF/HTML extraction, templates/JSON paths, streaming parsers, crypto, Access JWT, settings, YAML, email MIME, rate limits…) |
| `sh tests/dev-restart.sh && node tests/smoke.mjs` | 38 end-to-end checks against `wrangler dev` with mock upstreams: tenants and keys, models + fallback + custom schema, uploads (MD/HTML/PDF), search, RAG chat (JSON + SSE), cache, threads, handoff and Slack relay both ways, Slack events + signatures, email handler via `/cdn-cgi/handler/email`, versions/rollback, export, YAML round trip, stats, rate limiting |
| `node tests/screenshot.mjs` | Seeds a demo tenant and captures `docs/admin.png` and `docs/widget.png` with Playwright (resolved from `/tmp/pw`, or set `PLAYWRIGHT_DIR`) |
| `npm run build:widget` | Builds the widget and fails if it exceeds 50 KB gzipped (`public/widget/size.json`) |

The smoke test and screenshots run against a fresh local database; `tests/dev-restart.sh` resets `.wrangler/state`, rebuilds the UI, applies migrations and starts `wrangler dev` in the background.

---

## License

[MIT](LICENSE)
