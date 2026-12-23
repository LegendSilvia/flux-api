import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import worker from "../src/index.js";
import { accessToken, installAccessKeys, makeEnv, ORIGIN } from "./fakes.js";

await installAccessKeys();

const CLAUDE = "https://claude.ai/api/mcp/auth_callback";
const LOCAL = "http://localhost:3118/callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

const call = (env, path, init) => worker.fetch(new Request(ORIGIN + path, { redirect: "manual", ...init }), env);
const form = (fields) => ({ method: "POST", body: new URLSearchParams(fields) });

async function register(env, redirect = CLAUDE) {
  const res = await call(env, "/oauth/register", { method: "POST", body: JSON.stringify({ redirect_uris: [redirect] }) });
  return { status: res.status, ...(await res.json()) };
}
const authFields = (clientId, extra = {}) => ({
  response_type: "code", client_id: clientId, redirect_uri: CLAUDE, state: "s1",
  code_challenge: CHALLENGE, code_challenge_method: "S256", resource: `${ORIGIN}/mcp`, ...extra,
});
async function approve(env, fields, { jwt, origin = ORIGIN, decision = "approve" } = {}) {
  return call(env, "/oauth/authorize", {
    ...form({ ...fields, decision }),
    headers: { origin, "cf-access-jwt-assertion": jwt ?? (await accessToken()) },
  });
}
async function signIn(env, extra) {
  const { client_id } = await register(env);
  const fields = authFields(client_id, extra);
  const back = new URL((await approve(env, fields)).headers.get("location"));
  const exchange = {
    grant_type: "authorization_code", code: back.searchParams.get("code"), client_id,
    redirect_uri: fields.redirect_uri, code_verifier: VERIFIER, resource: `${ORIGIN}/mcp`,
  };
  const res = await call(env, "/oauth/token", form(exchange));
  return { client_id, exchange, back, status: res.status, tokens: await res.json() };
}
const rpc = async (env, token, method, params, headers = {}) => {
  const res = await call(env, "/mcp", {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() };
};
const refresh = async (env, client_id, refresh_token) => {
  const res = await call(env, "/oauth/token", form({ grant_type: "refresh_token", refresh_token, client_id }));
  return { status: res.status, ...(await res.json()) };
};
const spent = (env, kind) => env.USAGE.db.prepare("SELECT amount FROM usage WHERE period LIKE ?").get(`${kind}:%`)?.amount ?? 0;
const quietly = async (run) => {
  const { error } = console;
  console.error = () => {};
  try { return await run(); } finally { console.error = error; }
};

test("the page and the key API work as before", async () => {
  const env = makeEnv();
  assert.match(await (await call(env, "/")).text(), /<title>FLUX Playground/);
  assert.equal((await (await call(env, "/api")).json()).endpoint, "POST /generate");
  const body = JSON.stringify({ prompt: "slime", width: 512, height: 512 });
  const headers = { "content-type": "application/json" };
  assert.equal((await call(env, "/generate", { method: "POST", body, headers })).status, 401);
  assert.equal(env.calls.ai.length, 0);
  const res = await call(env, "/generate", { method: "POST", body, headers: { ...headers, "x-access-key": "test-key" } });
  const data = await res.json();
  assert.equal(res.status, 200);
  assert.deepEqual(Object.keys(data), [
    "image", "mime", "model", "scenario", "style", "width", "height", "transparent", "prompt", "estimated_neurons", "ms",
  ]);
  const multipart = new FormData();
  multipart.append("prompt", "slime");
  multipart.append("ref", new Blob(["x"]), "ref.png");
  const viaForm = await call(env, "/generate", { method: "POST", body: multipart, headers: { "x-access-key": "test-key" } });
  assert.equal(viaForm.status, 200);
  assert.equal((await (await call(env, "/usage")).json()).neurons_today, spent(env, "neurons"));
  assert.equal((await call(env, "/nope")).status, 404);
});

test("without a valid token /mcp answers 401, points to the sign-in and runs nothing", async () => {
  const env = makeEnv();
  for (const headers of [{}, { authorization: "Bearer nope" }, { "x-access-key": "test-key" }]) {
    for (const method of ["POST", "GET"]) {
      const res = await call(env, "/mcp", { method, headers });
      assert.equal(res.status, 401);
      assert.match(res.headers.get("www-authenticate"), /resource_metadata="[^"]+\/\.well-known\/oauth-protected-resource\/mcp"/);
    }
  }
  const pr = await (await call(env, "/.well-known/oauth-protected-resource/mcp")).json();
  assert.equal(pr.resource, `${ORIGIN}/mcp`);
  const as = await (await call(env, "/.well-known/oauth-authorization-server")).json();
  assert.equal(as.issuer, pr.authorization_servers[0]);
  assert.equal(env.calls.ai.length, 0);
});

test("registration takes only Claude's callback and localhost, and stores nothing", async () => {
  const env = makeEnv();
  for (const uri of [CLAUDE, LOCAL, "http://127.0.0.1:50000/cb", "http://[::1]:9/cb"]) assert.equal((await register(env, uri)).status, 201, uri);
  for (const uri of [
    "https://evil.example/cb", `${CLAUDE}/x`, `${CLAUDE}?a=1`, "https://claude.ai.evil.example/api/mcp/auth_callback",
    "http://localhost.evil.example/cb", "http://localhost@evil.example/cb", "http://user@localhost/cb", "https://localhost/cb", "javascript:alert(1)", "",
  ]) assert.equal((await register(env, uri)).status, 400, uri);
  assert.equal((await call(env, "/oauth/register", { method: "POST", body: "not json" })).status, 400);
  assert.equal(env.USAGE.db.prepare("SELECT count(*) AS n FROM oauth_tokens").get().n, 0);
});

test("the approval page needs a real Access login", async () => {
  const env = makeEnv();
  const { client_id } = await register(env);
  const past = Math.floor(Date.now() / 1000) - 10;
  const b64 = (v) => Buffer.from(JSON.stringify(v)).toString("base64url");
  const bad = {
    missing: "", garbage: "a.b.c", forged: await accessToken({}, { forged: true }),
    otherApp: await accessToken({ aud: ["other"] }), noAudience: await accessToken({ aud: undefined }),
    otherTeam: await accessToken({ iss: "https://other.cloudflareaccess.com" }),
    expired: await accessToken({ exp: past }), noExpiry: await accessToken({ exp: undefined }),
    serviceToken: await accessToken({ email: undefined, common_name: "bot" }),
    algNone: `${b64({ alg: "none", kid: "k1" })}.${b64({ email: "x@example.com" })}.`,
    unknownKey: await accessToken({}, { header: { kid: "k9" } }),
  };
  for (const [name, jwt] of Object.entries(bad)) {
    assert.equal((await approve(env, authFields(client_id), { jwt })).status, 403, name);
  }
  const open = makeEnv({ ACCESS_AUD: undefined });
  assert.equal((await approve(open, authFields(client_id))).status, 503);
});

test("the approval page shows who and where, and refuses other sites, addresses and weak requests", async () => {
  const env = makeEnv();
  const { client_id } = await register(env);
  const headers = { "cf-access-jwt-assertion": await accessToken() };
  const show = (extra) => call(env, `/oauth/authorize?${new URLSearchParams(authFields(client_id, extra))}`, { headers });

  const res = await show({ state: '"><script>x</script>' });
  const html = await res.text();
  assert.equal(res.status, 200);
  assert.match(html, /owner@example\.com/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(res.headers.get("content-security-policy"), /form-action 'self' https:\/\/claude\.ai; frame-ancestors 'none'/);
  assert.match(await (await show({ redirect_uri: LOCAL })).text(), /Approve only if you just started this/);

  assert.equal((await show({ redirect_uri: "https://evil.example/cb" })).status, 400);
  assert.equal((await show({ client_id: "someone" })).status, 400);
  const errorOf = (r) => new URL(r.headers.get("location")).searchParams.get("error");
  assert.equal(errorOf(await show({ code_challenge_method: "plain" })), "invalid_request");
  assert.equal(errorOf(await show({ resource: "https://other.example/mcp" })), "invalid_target");
  assert.equal(errorOf(await approve(env, authFields(client_id), { decision: "deny" })), "access_denied");
  for (const origin of ["https://evil.example", "null"]) {
    assert.equal((await approve(env, authFields(client_id), { origin })).status, 403);
  }
  assert.equal(env.USAGE.db.prepare("SELECT count(*) AS n FROM oauth_tokens").get().n, 0);
});

test("a sign-in gives a working token and stores only hashes", async () => {
  const env = makeEnv();
  const { status, tokens, back } = await signIn(env);
  assert.equal(status, 200);
  assert.equal(back.searchParams.get("state"), "s1");
  assert.equal(back.searchParams.get("iss"), ORIGIN);
  assert.equal((await rpc(env, tokens.access_token, "ping")).status, 200);
  const stored = JSON.stringify(env.USAGE.db.prepare("SELECT * FROM oauth_tokens").all());
  for (const secret of [tokens.access_token, tokens.refresh_token, back.searchParams.get("code")]) assert.ok(!stored.includes(secret));
  assert.equal((await rpc(env, tokens.refresh_token, "ping")).status, 401, "a refresh token is not an access token");
  env.USAGE.db.exec("UPDATE oauth_tokens SET expires_at = 1 WHERE kind = 'access'");
  assert.equal((await rpc(env, tokens.access_token, "ping")).status, 401, "expired");
});

test("a code needs the right verifier, client and address, and works once", async () => {
  for (const wrong of [{ code_verifier: "w".repeat(50) }, { client_id: "flux-other" }, { redirect_uri: LOCAL }, { code: "nope" }]) {
    const env = makeEnv();
    const { client_id } = await register(env);
    const back = new URL((await approve(env, authFields(client_id))).headers.get("location"));
    const fields = { grant_type: "authorization_code", code: back.searchParams.get("code"), client_id, redirect_uri: CLAUDE, code_verifier: VERIFIER };
    const res = await call(env, "/oauth/token", form({ ...fields, ...wrong }));
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error, "invalid_grant");
  }
  const env = makeEnv();
  const { exchange, tokens } = await signIn(env);
  assert.equal((await call(env, "/oauth/token", form(exchange))).status, 400);
  assert.equal((await rpc(env, tokens.access_token, "ping")).status, 401, "using a code twice ends the sign-in");
});

test("refresh tokens rotate, and a late second use ends the sign-in", async () => {
  const env = makeEnv();
  const { client_id, tokens } = await signIn(env);
  assert.equal((await refresh(env, "flux-other", tokens.refresh_token)).error, "invalid_grant");
  const second = await refresh(env, client_id, tokens.refresh_token);
  assert.equal(second.status, 200);
  assert.notEqual(second.refresh_token, tokens.refresh_token);
  assert.equal((await refresh(env, client_id, tokens.refresh_token)).status, 200, "a lost answer can be asked for again");
  env.USAGE.db.exec("UPDATE oauth_tokens SET used_at = used_at - 120 WHERE used_at IS NOT NULL");
  assert.equal((await refresh(env, client_id, tokens.refresh_token)).error, "invalid_grant");
  assert.equal((await rpc(env, second.access_token, "ping")).status, 401);
  assert.equal((await refresh(env, client_id, second.refresh_token)).error, "invalid_grant");
});

test("protocol: versions, notifications and unknown things", async () => {
  const env = makeEnv();
  const { tokens } = await signIn(env);
  const t = tokens.access_token;
  const init = async (protocolVersion) => (await rpc(env, t, "initialize", { protocolVersion })).body.result.protocolVersion;
  assert.equal(await init("2025-06-18"), "2025-06-18");
  assert.equal(await init("1999-01-01"), "2025-11-25");
  assert.equal((await rpc(env, t, "server/discover")).body.error.code, -32601);
  assert.equal((await rpc(env, t, "ping", {}, { "mcp-protocol-version": "2026-07-28" })).status, 400);
  assert.equal((await rpc(env, t, "tools/call", { name: "nope" })).body.error.code, -32602);
  const headers = { authorization: `Bearer ${t}` };
  const note = await call(env, "/mcp", { method: "POST", headers, body: '{"jsonrpc":"2.0","method":"notifications/initialized"}' });
  assert.equal(note.status, 202);
  assert.equal((await call(env, "/mcp", { method: "POST", headers, body: "{" })).status, 400);
  assert.equal((await call(env, "/mcp", { method: "GET", headers })).status, 405);
});

test("a small image comes back whole, with a link to the same file", async () => {
  const env = makeEnv();
  const { tokens } = await signIn(env);
  const args = { prompt: "blue slime", style: "low-poly", width: 512, height: 512, seed: 7 };
  const { content, isError } = (await rpc(env, tokens.access_token, "tools/call", { name: "generate_image", arguments: args })).body.result;
  assert.ok(!isError);
  assert.equal(content[0].type, "image");
  assert.equal(content[0].mimeType, "image/png");
  assert.match(env.calls.ai[0].prompt, /^blue slime, low-poly/);
  assert.equal(env.calls.ai[0].seed, "7");
  assert.equal(spent(env, "neurons"), 27);
  assert.equal(spent(env, "images"), 0);
  const info = JSON.parse(content[1].text);
  const file = await call(env, new URL(info.full_size_url).pathname);
  assert.equal(file.headers.get("content-type"), "image/png");
  assert.equal(Buffer.from(await file.arrayBuffer()).toString("base64"), content[0].data);
  assert.equal((await call(env, `/i/${"x".repeat(43)}.png`)).status, 404);
  env.USAGE.db.exec("UPDATE mcp_images SET expires_at = 1");
  assert.equal((await call(env, new URL(info.full_size_url).pathname)).status, 404, "expired");
});

test("a big image comes back as a preview and downloads whole", async () => {
  const env = makeEnv();
  env.AI.bytes = 2_600_000; // more than one D1 value can hold
  const { tokens } = await signIn(env);
  const make = async () => (await rpc(env, tokens.access_token, "tools/call", { name: "generate_image", arguments: { prompt: "x" } })).body.result;
  const { content } = await make();
  assert.equal(content[0].mimeType, "image/webp");
  assert.equal(spent(env, "images"), 1);
  const file = await call(env, new URL(JSON.parse(content[1].text).full_size_url).pathname);
  assert.equal((await file.arrayBuffer()).byteLength, 2_600_008);

  env.IMAGES_MONTHLY_LIMIT = "1";
  const without = await make();
  assert.equal(without.content.length, 1, "no preview budget: the link alone");
  assert.match(without.content[0].text, /full_size_url/);
  env.USAGE.db.exec("DROP TABLE mcp_images");
  assert.match((await quietly(make)).content[0].text, /could not be stored/);
});

test("the daily budget stops MCP images too, and bad input is explained", async () => {
  const env = makeEnv({ NEURON_DAILY_LIMIT: "30" });
  const { tokens } = await signIn(env);
  const make = async (args) => (await rpc(env, tokens.access_token, "tools/call", { name: "generate_image", arguments: args })).body.result;
  const small = { prompt: "x", width: 512, height: 512 };
  assert.ok(!(await make(small)).isError);
  const refused = await make(small);
  assert.ok(refused.isError);
  assert.match(refused.content[0].text, /Daily Workers AI budget reached/);
  assert.equal(env.calls.ai.length, 1);
  for (const args of [undefined, {}, { prompt: "x", scenario: "nope" }, { prompt: "x", scenario: "edit" }, { prompt: "x", ref: "%%%" }]) {
    assert.ok((await make(args)).isError, JSON.stringify(args));
  }
  const usage = (await rpc(env, tokens.access_token, "tools/call", { name: "get_usage" })).body.result;
  assert.equal(JSON.parse(usage.content[0].text).images_left_512x512, 0);
  const options = (await rpc(env, tokens.access_token, "tools/call", { name: "list_options" })).body.result;
  assert.ok(JSON.parse(options.content[0].text).scenarios.length > 5);
});
