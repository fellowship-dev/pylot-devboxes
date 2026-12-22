// GitHub App installation tokens for private Cloudflare recipes. This is the
// Worker (WebCrypto) form of packages/broker/src/github-app.ts: an RS256 App
// JWT exchanged for a token limited to one repository and the ADR 0003
// permissions. The no-bundle Worker cannot load that Node module.

export const APP_ID_BINDING = "GITHUB_APP_ID";
export const APP_KEY_BINDING = "GITHUB_APP_PRIVATE_KEY";
export const TOKEN_PERMISSIONS = { contents: "write", pull_requests: "write", metadata: "read" };

const API = "https://api.github.com";
const APP_JWT_BACKDATE_SECONDS = 60;
const APP_JWT_LIFETIME_SECONDS = 540;

const b64url = bytes => btoa(String.fromCharCode(...new Uint8Array(bytes)))
  .replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const text = value => new TextEncoder().encode(value);

function derLength(length) {
  if (length < 0x80) return [length];
  const out = [];
  for (let n = length; n > 0; n >>= 8) out.unshift(n & 0xff);
  return [0x80 | out.length, ...out];
}

const der = (tag, body) => new Uint8Array([tag, ...derLength(body.length), ...body]);

// GitHub issues PKCS#1 ("BEGIN RSA PRIVATE KEY"); WebCrypto imports PKCS#8.
export function pkcs8FromPem(pem) {
  const match = /-----BEGIN (RSA )?PRIVATE KEY-----([\s\S]+?)-----END \1PRIVATE KEY-----/.exec(pem ?? "");
  if (!match) throw new Error("GitHub App key is not a PEM private key");
  const body = Uint8Array.from(atob(match[2].replace(/\s+/g, "")), c => c.charCodeAt(0));
  if (!match[1]) return body;
  const rsaAlgorithm = [0x30, 0x0d, 0x06, 0x09, 0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x01, 0x05, 0x00];
  return der(0x30, [0x02, 0x01, 0x00, ...rsaAlgorithm, ...der(0x04, body)]);
}

export async function appJwt(appId, pem, nowSeconds = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey("pkcs8", pkcs8FromPem(pem),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const head = b64url(text(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const body = b64url(text(JSON.stringify({
    iat: nowSeconds - APP_JWT_BACKDATE_SECONDS, exp: nowSeconds + APP_JWT_LIFETIME_SECONDS, iss: String(appId),
  })));
  const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, text(head + "." + body));
  return head + "." + body + "." + b64url(signature);
}

/** One GitHub REST call with a bearer token (App JWT or installation token). */
export function github(token, method, path, payload) {
  // Workers reject redirect "error" without a compatibility flag. With
  // "manual" a redirect is a non-ok response, which every caller refuses.
  return fetch(API + path, {
    method, redirect: "manual",
    headers: { authorization: "Bearer " + token, accept: "application/vnd.github+json",
      "x-github-api-version": "2022-11-28", "user-agent": "pylot-cloudflare",
      ...(payload ? { "content-type": "application/json" } : {}) },
    ...(payload ? { body: JSON.stringify(payload) } : {}),
  });
}

/** One installation token for `repo` ("owner/name") only. */
export async function mintRepoToken(env, repo) {
  const [owner, name] = repo.split("/");
  const jwt = await appJwt(env[APP_ID_BINDING], env[APP_KEY_BINDING]);
  const call = (method, path, payload) => github(jwt, method, path, payload);
  const installation = await call("GET", "/repos/" + encodeURIComponent(owner) + "/" + encodeURIComponent(name) + "/installation");
  if (!installation.ok) throw new Error("GitHub App installation lookup failed (HTTP " + installation.status + ")");
  const { id } = await installation.json();
  const minted = await call("POST", "/app/installations/" + id + "/access_tokens",
    { repositories: [name], permissions: TOKEN_PERMISSIONS });
  if (!minted.ok) throw new Error("GitHub App token request failed (HTTP " + minted.status + ")");
  const { token, expires_at: expiresAt } = await minted.json();
  if (typeof token !== "string" || typeof expiresAt !== "string") throw new Error("GitHub App token response is incomplete");
  return { token, expiresAt };
}
