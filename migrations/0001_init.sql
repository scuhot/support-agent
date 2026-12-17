-- Support Agent schema (Cloudflare D1 / SQLite).
-- Secrets (provider API keys, Slack tokens, Pinecone key) are stored AES-GCM encrypted ("enc:…")
-- or as "${ENV_VAR}" references resolved from Worker secrets at call time. Tenant API keys are SHA-256 hashed.

CREATE TABLE tenants (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  settings    TEXT NOT NULL DEFAULT '{}',   -- non-secret JSON settings (knowledge_base, widget, chat, slack, email, ...)
  secrets     TEXT NOT NULL DEFAULT '{}',   -- JSON map name -> "enc:..." | "${ENV_VAR}"
  kb_version  INTEGER NOT NULL DEFAULT 0,   -- bumped on every KB change; part of the response-cache key
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL
);

CREATE TABLE api_keys (
  id           TEXT PRIMARY KEY,
  tenant_id    TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  name         TEXT NOT NULL DEFAULT '',
  prefix       TEXT NOT NULL,               -- first characters, shown in the admin panel
  key_hash     TEXT NOT NULL UNIQUE,        -- SHA-256 hex of the full key
  scope        TEXT NOT NULL DEFAULT 'full' CHECK (scope IN ('full', 'widget')),
  revoked      INTEGER NOT NULL DEFAULT 0,
  created_at   INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE INDEX api_keys_tenant ON api_keys(tenant_id);

CREATE TABLE models (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  type        TEXT NOT NULL CHECK (type IN ('chat', 'embedding')),
  name        TEXT NOT NULL,                -- user-defined provider name
  endpoint    TEXT NOT NULL,
  api_key     TEXT NOT NULL DEFAULT '',     -- "enc:..." | "${ENV_VAR}" | ''
  model       TEXT NOT NULL DEFAULT '',
  format      TEXT NOT NULL DEFAULT 'openai-compatible' CHECK (format IN ('openai-compatible', 'custom')),
  schema      TEXT,                         -- JSON custom request/response schema (format = custom)
  dimensions  INTEGER,                      -- embeddings only
  priority    INTEGER NOT NULL DEFAULT 0,   -- fallback order, lowest first (put cheaper models first)
  enabled     INTEGER NOT NULL DEFAULT 1,
  params      TEXT NOT NULL DEFAULT '{}',   -- temperature, max_tokens, batch_size, extra headers ...
  created_at  INTEGER NOT NULL,
  updated_at  INTEGER NOT NULL,
  UNIQUE (tenant_id, type, name)
);
CREATE INDEX models_tenant ON models(tenant_id, type, priority);

CREATE TABLE documents (
  id              TEXT PRIMARY KEY,
  tenant_id       TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  title           TEXT NOT NULL,
  source          TEXT NOT NULL DEFAULT '',
  content_type    TEXT NOT NULL DEFAULT 'text/plain',
  current_version INTEGER NOT NULL DEFAULT 0,
  status          TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'indexing', 'ready', 'error')),
  chunk_count     INTEGER NOT NULL DEFAULT 0,
  error           TEXT,
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);
CREATE INDEX documents_tenant ON documents(tenant_id, updated_at DESC);

CREATE TABLE document_versions (
  id           TEXT PRIMARY KEY,
  document_id  TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  tenant_id    TEXT NOT NULL,
  version      INTEGER NOT NULL,
  r2_key       TEXT NOT NULL,               -- extracted text; the original upload sits next to it (.orig)
  content_hash TEXT NOT NULL,
  size         INTEGER NOT NULL,
  title        TEXT NOT NULL DEFAULT '',
  note         TEXT NOT NULL DEFAULT '',
  created_at   INTEGER NOT NULL,
  UNIQUE (document_id, version)
);

CREATE TABLE chunks (
  id          TEXT PRIMARY KEY,
  tenant_id   TEXT NOT NULL,
  document_id TEXT NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
  version     INTEGER NOT NULL,
  idx         INTEGER NOT NULL,
  content     TEXT NOT NULL,
  embedding   BLOB,                         -- Float32 vector, only with the in-D1 vector backend
  dims        INTEGER,
  state       TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'indexed', 'error')),
  created_at  INTEGER NOT NULL
);
CREATE INDEX chunks_state ON chunks(state, tenant_id);
CREATE INDEX chunks_doc ON chunks(document_id, version);
CREATE INDEX chunks_tenant ON chunks(tenant_id, state);

CREATE TABLE threads (
  id               TEXT PRIMARY KEY,
  tenant_id        TEXT NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
  channel          TEXT NOT NULL CHECK (channel IN ('web', 'email', 'slack', 'api')),
  user_ref         TEXT NOT NULL DEFAULT '',  -- email address, Slack user, widget visitor id ...
  subject          TEXT NOT NULL DEFAULT '',
  status           TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'handoff', 'closed')),
  handoff_reason   TEXT,
  handoff_at       INTEGER,
  slack_channel    TEXT,
  slack_ts         TEXT,                      -- Slack thread root; agent replies there flow back to the user
  sentiment        REAL,                      -- running average of user messages, -1..1
  message_count    INTEGER NOT NULL DEFAULT 0,
  metadata         TEXT NOT NULL DEFAULT '{}',
  created_at       INTEGER NOT NULL,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX threads_tenant ON threads(tenant_id, updated_at DESC);
CREATE INDEX threads_slack ON threads(slack_ts);

CREATE TABLE messages (
  id          INTEGER PRIMARY KEY AUTOINCREMENT, -- monotonic: widgets poll with ?after=<id>
  thread_id   TEXT NOT NULL REFERENCES threads(id) ON DELETE CASCADE,
  tenant_id   TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'agent', 'system')),
  content     TEXT NOT NULL,
  citations   TEXT,                          -- JSON array
  sentiment   REAL,
  model       TEXT,                          -- model name that answered, 'cache' for cache hits
  cached      INTEGER NOT NULL DEFAULT 0,
  external_id TEXT,                          -- email Message-ID / Slack ts
  created_at  INTEGER NOT NULL
);
CREATE INDEX messages_thread ON messages(thread_id, id);
CREATE INDEX messages_tenant ON messages(tenant_id, created_at);
CREATE INDEX messages_external ON messages(external_id);

-- Fixed-window rate limiting in D1 (one UPSERT per request). KV is avoided: 1,000 writes/day on the free tier.
CREATE TABLE rate_limits (
  key     TEXT NOT NULL,
  window  INTEGER NOT NULL,
  count   INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window)
);
