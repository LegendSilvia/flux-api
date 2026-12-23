/**
 * Sign-in for the MCP endpoint: a small OAuth 2.1 authorization server (code + PKCE, refresh tokens).
 *
 * Who may approve is decided by Cloudflare Access, which sits in front of /oauth/authorize only; the page
 * checks the Access token itself and refuses everyone while ACCESS_TEAM_DOMAIN / ACCESS_AUD are missing.
 *
 * Tokens may only be sent to Claude's own callback or to an app on the person's own computer. Every client
 * is therefore equal, and registration stores nothing: a stranger who registers gets an id and no more.
 *
 * State is in D1 (table oauth_tokens, hashes only). KV is not used.
 */
import { accessEmail } from "./access.js";

const CODE_TTL = 120;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 86400; // renewed on every refresh, so this is "30 days without use"
const REFRESH_GRACE = 60; // a client may repeat a refresh whose answer it lost

const HOSTED_CALLBACKS = ["https://claude.ai/api/mcp/auth_callback", "https://claude.com/api/mcp/auth_callback"];

const now = () => Math.floor(Date.now() / 1000);
const b64url = (bytes) =>
  btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const randomToken = () => b64url(crypto.getRandomValues(new Uint8Array(32)));
const sha256 = async (text) => b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));

const originOf = (request) => new URL(request.url).origin;
export const resourceOf = (request) => `${originOf(request)}/mcp`;

const noStoreJson = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
const oauthError = (error, description, status = 400) =>
  noStoreJson({ error, error_description: description }, status);

function redirectKind(uri) {
  if (HOSTED_CALLBACKS.includes(uri)) return "claude";
  let url;
  try {
    url = new URL(uri);
  } catch {
    return null;
  }
  // Native apps listen on a random port (RFC 8252), so any port is fine on the person's own computer.
  const loopback = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (url.protocol === "http:" && loopback && !url.username && !url.password && !url.hash) return "loopback";
  return null;
}

// Ids handed out by /oauth/register, or the URL of a client's metadata document (CIMD). The document isn't
// fetched: what it could add, the allowed redirect addresses, is already fixed above and stricter.
const validClientId = (id) => /^flux-[0-9a-f-]{36}$/.test(id) || /^https:\/\/[\w./-]{1,300}$/.test(id);

function metadata(request) {
  const origin = originOf(request);
  return {
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    authorization_response_iss_parameter_supported: true,
    client_id_metadata_document_supported: true,
  };
}

async function register(request) {
  const body = await request.json().catch(() => null);
  const uris = body?.redirect_uris;
  if (!Array.isArray(uris) || !uris.length || !uris.every((u) => typeof u === "string" && redirectKind(u))) {
    return oauthError("invalid_redirect_uri", "Only Claude's callback or a localhost address can receive a sign-in.");
  }
  return noStoreJson(
    {
      client_id: `flux-${crypto.randomUUID()}`,
      client_id_issued_at: now(),
      redirect_uris: uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(typeof body.client_name === "string" ? { client_name: body.client_name.slice(0, 100) } : {}),
    },
    201,
  );
}

const esc = (s) =>
  String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function page(title, body, status = 200, formTarget = "") {
  return new Response(
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${esc(title)}</title><style>
body{font:15px/1.5 system-ui,sans-serif;max-width:480px;margin:48px auto;padding:0 20px;color:#1d1d1f;background:#f6f5f2}
h1{font-size:20px}.warn{border-left:3px solid #d4a72c;padding-left:12px}button{font:inherit;padding:8px 18px;margin:16px 8px 0 0;border-radius:6px;border:1px solid #bbb;cursor:pointer}
.go{background:#3b5bdb;border-color:#3b5bdb;color:#fff}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`,
    {
      status,
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        // Browsers apply form-action to the redirect after the form too, so the client's address is listed.
        "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; form-action 'self' ${formTarget}; frame-ancestors 'none'; base-uri 'none'`,
        "x-frame-options": "DENY",
        "x-content-type-options": "nosniff",
        // Not "no-referrer": that would turn the form's Origin header into "null".
        "referrer-policy": "same-origin",
      },
    },
  );
}

const AUTH_FIELDS = [
  "response_type", "client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "resource", "scope",
];

async function authorize(request, env) {
  if (!env.ACCESS_TEAM_DOMAIN || !env.ACCESS_AUD || !env.USAGE) {
    return page("Sign-in is not set up", "<p>ACCESS_TEAM_DOMAIN, ACCESS_AUD or the USAGE database is missing on this Worker.</p>", 503);
  }
  const email = await accessEmail(request, env);
  if (!email) return page("Not signed in", "<p>This page only works through its Cloudflare Access login.</p>", 403);

  const post = request.method === "POST";
  if (post && request.headers.get("origin") !== originOf(request)) {
    return page("Cannot connect", "<p>The form was sent from another site.</p>", 403);
  }
  const source = post ? await request.formData() : new URL(request.url).searchParams;
  const q = Object.fromEntries(AUTH_FIELDS.map((k) => [k, String(source.get(k) ?? "")]));

  // Without a trusted address to send the answer to, errors stay on this page.
  const kind = redirectKind(q.redirect_uri);
  if (!kind || !validClientId(q.client_id)) {
    return page("Cannot connect", "<p>This app is not one that FLUX Playground sends sign-ins to.</p>", 400);
  }
  const answer = (params) => {
    const url = new URL(q.redirect_uri);
    if (q.state) params.state = q.state;
    for (const [k, v] of Object.entries({ ...params, iss: originOf(request) })) url.searchParams.set(k, v);
    return new Response(null, { status: 302, headers: { location: url.href, "cache-control": "no-store" } });
  };
  if (q.response_type !== "code") return answer({ error: "unsupported_response_type" });
  if (q.code_challenge_method !== "S256" || !/^[\w-]{43}$/.test(q.code_challenge)) {
    return answer({ error: "invalid_request", error_description: "PKCE with S256 is required." });
  }
  const resource = resourceOf(request);
  if (q.resource && q.resource.replace(/\/$/, "") !== resource) return answer({ error: "invalid_target" });

  if (!post) {
    const target = new URL(q.redirect_uri);
    const who = kind === "claude" ? "Claude" : "an app on this computer";
    const fields = AUTH_FIELDS.map((k) => `<input type="hidden" name="${k}" value="${esc(q[k])}">`).join("");
    return page(
      `Connect ${who} to FLUX Playground?`,
      `<p>It will be able to make images with your daily allowance and see how much is left.</p>
<p>Signed in as <b>${esc(email)}</b>. The sign-in goes to <b>${esc(target.host)}</b>.</p>
${kind === "loopback" ? '<p class="warn">Approve only if you just started this from an app such as Claude Code.</p>' : ""}
<form method="post" action="/oauth/authorize">${fields}
<button class="go" name="decision" value="approve">Approve</button><button name="decision" value="deny">Deny</button></form>`,
      200,
      target.origin,
    );
  }

  if (source.get("decision") !== "approve") return answer({ error: "access_denied" });
  const code = randomToken();
  await env.USAGE.prepare(
    `INSERT INTO oauth_tokens (hash, kind, grant_id, client_id, email, resource, redirect_uri, challenge, expires_at)
     VALUES (?1, 'code', ?2, ?3, ?4, ?5, ?6, ?7, ?8)`,
  )
    .bind(await sha256(code), crypto.randomUUID(), q.client_id, email, resource, q.redirect_uri, q.code_challenge, now() + CODE_TTL)
    .run();
  return answer({ code });
}

async function issue(env, grant) {
  const access = randomToken();
  const refresh = randomToken();
  const t = now();
  const insert = env.USAGE.prepare(
    `INSERT INTO oauth_tokens (hash, kind, grant_id, client_id, email, resource, expires_at)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)`,
  );
  const row = [grant.grant_id, grant.client_id, grant.email, grant.resource];
  await env.USAGE.batch([
    insert.bind(await sha256(access), "access", ...row, t + ACCESS_TTL),
    insert.bind(await sha256(refresh), "refresh", ...row, t + REFRESH_TTL),
    env.USAGE.prepare("DELETE FROM oauth_tokens WHERE expires_at < ?1").bind(t),
  ]);
  return noStoreJson({ access_token: access, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh });
}

// A code or refresh token that comes back after its use may be stolen: end that sign-in.
async function refuseReused(env, hash) {
  await env.USAGE.prepare(
    "DELETE FROM oauth_tokens WHERE grant_id = (SELECT grant_id FROM oauth_tokens WHERE hash = ?1 AND used_at IS NOT NULL)",
  )
    .bind(hash)
    .run();
  return oauthError("invalid_grant", "The code or refresh token is not valid. Sign in again.");
}

async function token(request, env) {
  if (!env.USAGE) return oauthError("server_error", "The USAGE database is missing.", 503);
  const form = await request.formData().catch(() => null);
  if (!form) return oauthError("invalid_request", "Send application/x-www-form-urlencoded.");
  const get = (k) => String(form.get(k) ?? "");
  const clientId = get("client_id");
  const resource = get("resource");
  if (resource && resource.replace(/\/$/, "") !== resourceOf(request)) {
    return oauthError("invalid_target", "Unknown resource.");
  }
  const t = now();

  if (get("grant_type") === "authorization_code") {
    const hash = await sha256(get("code"));
    const row = await env.USAGE.prepare(
      "UPDATE oauth_tokens SET used_at = ?2 WHERE hash = ?1 AND kind = 'code' AND used_at IS NULL RETURNING *",
    )
      .bind(hash, t)
      .first();
    if (!row) return refuseReused(env, hash);
    const valid =
      row.expires_at >= t &&
      row.client_id === clientId &&
      row.redirect_uri === get("redirect_uri") &&
      row.challenge === (await sha256(get("code_verifier")));
    return valid ? issue(env, row) : oauthError("invalid_grant", "The code is not valid. Sign in again.");
  }

  if (get("grant_type") === "refresh_token") {
    const hash = await sha256(get("refresh_token"));
    const row = await env.USAGE.prepare(
      `UPDATE oauth_tokens SET used_at = COALESCE(used_at, ?2)
       WHERE hash = ?1 AND kind = 'refresh' AND client_id = ?3 AND expires_at >= ?2 AND (used_at IS NULL OR used_at > ?4)
       RETURNING *`,
    )
      .bind(hash, t, clientId, t - REFRESH_GRACE)
      .first();
    return row ? issue(env, row) : refuseReused(env, hash);
  }

  return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token.");
}

/** Null when the request carries a valid access token for /mcp, otherwise the 401 that starts a sign-in. */
export async function requireToken(request, env) {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") || "")?.[1];
  if (bearer) {
    const row = await env.USAGE.prepare(
      "SELECT 1 AS ok FROM oauth_tokens WHERE hash = ?1 AND kind = 'access' AND resource = ?2 AND expires_at >= ?3",
    )
      .bind(await sha256(bearer), resourceOf(request), now())
      .first();
    if (row) return null;
  }
  const pointer = `Bearer resource_metadata="${originOf(request)}/.well-known/oauth-protected-resource/mcp"`;
  return noStoreJson({ error: "Sign in to use this MCP server." }, 401, {
    "www-authenticate": bearer ? `${pointer}, error="invalid_token"` : pointer,
  });
}

/** Answers the OAuth paths; null for every other path. */
export async function handleOAuth(request, env) {
  const { pathname } = new URL(request.url);
  const { method } = request;
  if (method === "GET" && /^\/\.well-known\/oauth-protected-resource(\/mcp)?$/.test(pathname)) {
    return noStoreJson({
      resource: resourceOf(request),
      authorization_servers: [originOf(request)],
      bearer_methods_supported: ["header"],
      resource_name: "FLUX Playground",
    });
  }
  if (method === "GET" && pathname === "/.well-known/oauth-authorization-server") return noStoreJson(metadata(request));
  if (method === "POST" && pathname === "/oauth/register") return register(request);
  if (method === "POST" && pathname === "/oauth/token") return token(request, env);
  if ((method === "GET" || method === "POST") && pathname === "/oauth/authorize") return authorize(request, env);
  return null;
}
