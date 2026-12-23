// Checks the Cloudflare Access token (Cf-Access-Jwt-Assertion): RS256 signature, issuer, audience, dates.

const KEYS_TTL_MS = 3600_000;
const REFETCH_MIN_MS = 30_000;
let cache = null; // { team, keys, at }

const b64urlToBytes = (s) => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/"));
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
};
const parsePart = (s) => JSON.parse(new TextDecoder().decode(b64urlToBytes(s)));

async function signingKey(team, kid) {
  const find = () => (cache?.team === team ? cache.keys.find((k) => k.kid === kid) : undefined);
  const age = cache?.team === team ? Date.now() - cache.at : Infinity;
  const known = find();
  if (known && age < KEYS_TTL_MS) return known;
  // An unknown key id can mean the keys rotated, but don't let bad tokens cause a fetch each.
  if (age < REFETCH_MIN_MS) return known;
  const res = await fetch(`https://${team}/cdn-cgi/access/certs`);
  if (!res.ok) throw new Error(`Access keys returned HTTP ${res.status}`);
  const { keys } = await res.json();
  cache = { team, keys, at: Date.now() };
  return find();
}

/** The signed-in person's email, or null when the token is missing or not valid for this application. */
export async function accessEmail(request, env) {
  const token = request.headers.get("cf-access-jwt-assertion");
  const parts = token?.split(".");
  if (parts?.length !== 3) return null;
  let header, claims, signature;
  try {
    header = parsePart(parts[0]);
    claims = parsePart(parts[1]);
    signature = b64urlToBytes(parts[2]);
  } catch {
    return null;
  }
  if (header.alg !== "RS256" || !header.kid) return null;

  const jwk = await signingKey(env.ACCESS_TEAM_DOMAIN, header.kid);
  if (!jwk) return null;
  const key = await crypto.subtle.importKey(
    "jwk",
    { kty: jwk.kty, n: jwk.n, e: jwk.e },
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["verify"],
  );
  const signed = new TextEncoder().encode(`${parts[0]}.${parts[1]}`);
  if (!(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, signature, signed))) return null;

  const now = Date.now() / 1000;
  if (claims.iss !== `https://${env.ACCESS_TEAM_DOMAIN}`) return null;
  if (![].concat(claims.aud ?? []).includes(env.ACCESS_AUD)) return null;
  if (!(claims.exp > now) || claims.nbf > now + 5) return null;
  // People only: service tokens carry no email.
  return typeof claims.email === "string" && claims.email ? claims.email : null;
}
