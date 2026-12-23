// Stand-ins for the Worker's bindings: D1 on node:sqlite, a fake model, fake Images and a fake Access team.
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export const ORIGIN = "https://flux.example.workers.dev";
const TEAM = "team.example.com";
const AUD = "test-audience";

function d1() {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE usage (period TEXT PRIMARY KEY, amount REAL NOT NULL DEFAULT 0)");
  db.exec(readFileSync(new URL("../migrations/0001_mcp.sql", import.meta.url), "utf8"));
  const statement = (sql, args = []) => ({
    bind: (...values) => statement(sql, values),
    first: async () => db.prepare(sql).get(...args) ?? null,
    all: async () => ({ results: db.prepare(sql).all(...args) }),
    run: async () => db.prepare(sql).run(...args),
  });
  return {
    db,
    prepare: (sql) => statement(sql),
    batch: async (list) => {
      db.exec("BEGIN");
      try {
        for (const s of list) await s.run();
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };
}

const png = (size) => Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), Buffer.alloc(size, 7)]);

export function makeEnv(overrides = {}) {
  const calls = { ai: [], images: [] };
  return {
    calls,
    ACCESS_KEY: "test-key",
    ACCESS_TEAM_DOMAIN: TEAM,
    ACCESS_AUD: AUD,
    USAGE: d1(),
    AI: {
      async run(id, input) {
        const form = await new Response(input.multipart.body, { headers: { "content-type": input.multipart.contentType } }).formData();
        calls.ai.push(Object.fromEntries(form));
        return { image: png(this.bytes).toString("base64") };
      },
      bytes: 1000,
    },
    IMAGES: {
      info: async () => ({ width: 100, height: 100 }),
      input: () => ({
        transform: (options) => ({
          output: async (format) => {
            calls.images.push({ ...options, ...format });
            return { response: () => new Response(format.format === "image/webp" ? Buffer.from("RIFF1234WEBP") : png(2000)) };
          },
        }),
      }),
    },
    ...overrides,
  };
}

const b64url = (value) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
const algorithm = { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]) };
const pair = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);
const stranger = await crypto.subtle.generateKey(algorithm, true, ["sign", "verify"]);

export async function accessToken(claims = {}, { forged = false, header = {} } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const body = { iss: `https://${TEAM}`, aud: [AUD], email: "owner@example.com", iat: now, exp: now + 600, ...claims };
  const signed = `${b64url({ alg: "RS256", kid: "k1", ...header })}.${b64url(body)}`;
  const key = forged ? stranger.privateKey : pair.privateKey;
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, Buffer.from(signed));
  return `${signed}.${Buffer.from(signature).toString("base64url")}`;
}

/** The only outside address the Worker calls: the Access team's public keys. */
export async function installAccessKeys() {
  const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const original = globalThis.fetch;
  globalThis.fetch = async (url, init) =>
    String(url) === `https://${TEAM}/cdn-cgi/access/certs`
      ? Response.json({ keys: [{ ...jwk, kid: "k1" }] })
      : original(url, init);
}
