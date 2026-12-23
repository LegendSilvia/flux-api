-- Sign-ins for the MCP endpoint. Only SHA-256 hashes of codes and tokens are stored.
CREATE TABLE IF NOT EXISTS oauth_tokens (
  hash TEXT PRIMARY KEY,
  kind TEXT NOT NULL,            -- code | access | refresh
  grant_id TEXT NOT NULL,        -- one per approval; revoking a sign-in deletes every row with its id
  client_id TEXT NOT NULL,
  email TEXT NOT NULL,
  resource TEXT NOT NULL,
  redirect_uri TEXT,             -- codes only
  challenge TEXT,                -- codes only (PKCE S256)
  expires_at INTEGER NOT NULL,   -- epoch seconds
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS oauth_tokens_grant ON oauth_tokens (grant_id);

-- Full-size images made through MCP, kept for a day behind an unguessable link.
CREATE TABLE IF NOT EXISTS mcp_images (
  id TEXT NOT NULL,
  part INTEGER NOT NULL,         -- base64 text is split, a D1 value holds at most 2 MB
  mime TEXT NOT NULL,
  data TEXT NOT NULL,
  expires_at INTEGER NOT NULL,
  PRIMARY KEY (id, part)
);
CREATE INDEX IF NOT EXISTS mcp_images_expiry ON mcp_images (expires_at);
