import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { AwsError, bakeSecretPin, fetchRecipeSecrets, getSecretString, resolveAwsCredentials, signV4, type AwsFetch } from "./aws.js";

const EXAMPLE = { accessKeyId: "AKIDEXAMPLE", secretAccessKey: "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY" };
const DATE = new Date("2015-08-30T12:36:00Z");

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: string;
}

function fakeFetch(routes: Record<string, (c: Call) => { status?: number; json?: unknown; text?: string }>) {
  const calls: Call[] = [];
  const fetch: AwsFetch = async (url, init) => {
    const call = { url, method: init.method, headers: init.headers ?? {}, body: init.body };
    calls.push(call);
    const route = routes[`${init.method} ${url}`];
    if (!route) return { ok: false, status: 404, json: async () => ({}), text: async () => "" };
    const r = route(call);
    const status = r.status ?? 200;
    return { ok: status < 300, status, json: async () => r.json, text: async () => r.text ?? JSON.stringify(r.json) };
  };
  return { fetch, calls };
}

describe("signV4", () => {
  it("matches the AWS SigV4 test suite get-vanilla vector", () => {
    const h = signV4({ method: "GET", url: "https://example.amazonaws.com/", region: "us-east-1", service: "service", credentials: EXAMPLE, date: DATE });
    expect(h.authorization).toBe(
      "AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE/20150830/us-east-1/service/aws4_request, SignedHeaders=host;x-amz-date, Signature=5fa00fa31553b73ebf1942676e86291e8372ff2a2260956d9b8aae1d763fbf31",
    );
    expect(h["x-amz-date"]).toBe("20150830T123600Z");
  });

  it("matches the IAM ListUsers example from the SigV4 documentation (query string, content-type)", () => {
    const h = signV4({
      method: "GET",
      url: "https://iam.amazonaws.com/?Version=2010-05-08&Action=ListUsers",
      region: "us-east-1",
      service: "iam",
      credentials: EXAMPLE,
      date: DATE,
      headers: { "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
    });
    expect(h.authorization).toMatch(/SignedHeaders=content-type;host;x-amz-date, Signature=5d672d79c15b13162d9279b0855cfba6789a8edb4c82c400e06b5924a6f2b5d7$/);
  });

  it("matches the AWS SDK signer for a Secrets Manager call with a session token", () => {
    // Reference value from @smithy/signature-v4 for the same request.
    const body = JSON.stringify({ SecretId: "x/y" });
    const h = signV4({
      method: "POST",
      url: "https://secretsmanager.us-east-1.amazonaws.com/",
      region: "us-east-1",
      service: "secretsmanager",
      credentials: { ...EXAMPLE, sessionToken: "TOKEN123" },
      body,
      date: DATE,
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "secretsmanager.GetSecretValue",
        "x-amz-content-sha256": createHash("sha256").update(body).digest("hex"),
      },
    });
    expect(h["x-amz-security-token"]).toBe("TOKEN123");
    expect(h.authorization).toMatch(/Signature=54a65f997d3cbd3f795d520be423cdbe1fa79748fa9c3a96b211ebdb1129043d$/);
  });
});

describe("resolveAwsCredentials", () => {
  it("prefers env keys", async () => {
    const { fetch, calls } = fakeFetch({});
    const c = await resolveAwsCredentials({ env: { AWS_ACCESS_KEY_ID: "AK", AWS_SECRET_ACCESS_KEY: "SK", AWS_SESSION_TOKEN: "ST" }, fetch });
    expect(c).toEqual({ accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "ST" });
    expect(calls).toEqual([]);
  });

  it("uses the container endpoint (relative URI) with the authorization token", async () => {
    const { fetch, calls } = fakeFetch({ "GET http://169.254.170.2/v2/creds": () => ({ json: { AccessKeyId: "AK", SecretAccessKey: "SK", Token: "ST", Expiration: "x" } }) });
    const c = await resolveAwsCredentials({ env: { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/creds", AWS_CONTAINER_AUTHORIZATION_TOKEN: "auth-1" }, fetch });
    expect(c).toEqual({ accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "ST" });
    expect(calls[0]!.headers.authorization).toBe("auth-1");
  });

  it("uses a full URI with the token file", async () => {
    const { fetch, calls } = fakeFetch({ "GET http://127.0.0.1:9000/creds": () => ({ json: { AccessKeyId: "AK", SecretAccessKey: "SK" } }) });
    const c = await resolveAwsCredentials({
      env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://127.0.0.1:9000/creds", AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE: "/t" },
      fetch,
      readFile: async () => "file-token\n",
    });
    expect(c.accessKeyId).toBe("AK");
    expect(calls[0]!.headers.authorization).toBe("file-token");
  });

  it("refuses a plain-http full URI on an arbitrary host", async () => {
    const { fetch } = fakeFetch({});
    await expect(resolveAwsCredentials({ env: { AWS_CONTAINER_CREDENTIALS_FULL_URI: "http://evil.example.com/creds" }, fetch })).rejects.toThrow(/not allowed/);
  });

  it("falls back to IMDSv2", async () => {
    const base = "http://169.254.169.254/latest/meta-data/iam/security-credentials/";
    const { fetch, calls } = fakeFetch({
      "PUT http://169.254.169.254/latest/api/token": () => ({ text: "imds-token" }),
      [`GET ${base}`]: () => ({ text: "build-role\n" }),
      [`GET ${base}build-role`]: () => ({ json: { AccessKeyId: "AK", SecretAccessKey: "SK", Token: "ST" } }),
    });
    expect(await resolveAwsCredentials({ env: {}, fetch })).toEqual({ accessKeyId: "AK", secretAccessKey: "SK", sessionToken: "ST" });
    expect(calls[2]!.headers["x-aws-ec2-metadata-token"]).toBe("imds-token");
  });

  it("explains when no source works", async () => {
    const { fetch } = fakeFetch({});
    await expect(resolveAwsCredentials({ env: {}, fetch })).rejects.toThrow(/no AWS credentials/);
  });
});

describe("Secrets Manager", () => {
  const env = { AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/creds", AWS_CONTAINER_AUTHORIZATION_TOKEN: "auth", AWS_REGION: "us-east-1" };
  const creds = () => ({ json: { AccessKeyId: "AK", SecretAccessKey: "SK", Token: "ST" } });

  it("signs GetSecretValue with container credentials and returns SecretString", async () => {
    const { fetch, calls } = fakeFetch({
      "GET http://169.254.170.2/creds": creds,
      "POST https://secretsmanager.us-east-1.amazonaws.com/": () => ({ json: { SecretString: '{"API_KEY":"v1","OTHER":"v2"}' } }),
    });
    expect(await getSecretString("devboxes/recipes/web", { env, fetch, date: DATE })).toBe('{"API_KEY":"v1","OTHER":"v2"}');
    const sm = calls[1]!;
    expect(JSON.parse(sm.body!)).toEqual({ SecretId: "devboxes/recipes/web" });
    expect(sm.headers["x-amz-target"]).toBe("secretsmanager.GetSecretValue");
    expect(sm.headers["x-amz-security-token"]).toBe("ST");
    expect(sm.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 Credential=AK\/20150830\/us-east-1\/secretsmanager\/aws4_request, SignedHeaders=content-type;host;x-amz-date;x-amz-security-token;x-amz-target, Signature=[0-9a-f]{64}$/);
  });

  it("reads exactly the pinned version when the build recorded one", async () => {
    const { fetch, calls } = fakeFetch({
      "GET http://169.254.170.2/creds": creds,
      "POST https://secretsmanager.us-east-1.amazonaws.com/": () => ({ json: { SecretString: '{"API_KEY":"v1"}' } }),
    });
    expect(await fetchRecipeSecrets("s", ["API_KEY"], { env, fetch, versionId: "v-pinned" })).toEqual({ API_KEY: "v1" });
    expect(JSON.parse(calls[1]!.body!)).toEqual({ SecretId: "s", VersionId: "v-pinned" });
  });

  it("a bake reads its secrets only at the pinned version: an id without one is refused, never read as current", () => {
    expect(bakeSecretPin({ DEVBOX_BAKE_SECRET_ID: "p/w/r/web", DEVBOX_BAKE_SECRET_VERSION: "v1" })).toEqual({ secretId: "p/w/r/web", versionId: "v1" });
    expect(bakeSecretPin({})).toBeUndefined();
    expect(() => bakeSecretPin({ DEVBOX_BAKE_SECRET_ID: "p/w/r/web" })).toThrow(/no pinned version/);
    expect(() => bakeSecretPin({ DEVBOX_BAKE_SECRET_ID: "p/w/r/web", DEVBOX_BAKE_SECRET_VERSION: "" })).toThrow(/no pinned version/);
  });

  it("takes the region from a secret ARN", async () => {
    const { fetch, calls } = fakeFetch({
      "GET http://169.254.170.2/creds": creds,
      "POST https://secretsmanager.eu-west-1.amazonaws.com/": () => ({ json: { SecretString: "{}" } }),
    });
    await getSecretString("arn:aws:secretsmanager:eu-west-1:000000000000:secret:x", { env: { ...env, AWS_REGION: "" }, fetch });
    expect(calls[1]!.url).toBe("https://secretsmanager.eu-west-1.amazonaws.com/");
  });

  it("narrows the bundle to the recipe's names and reports missing ones without values", async () => {
    const { fetch } = fakeFetch({
      "GET http://169.254.170.2/creds": creds,
      "POST https://secretsmanager.us-east-1.amazonaws.com/": () => ({ json: { SecretString: '{"API_KEY":"v1","OTHER":"v2"}' } }),
    });
    expect(await fetchRecipeSecrets("s", ["API_KEY"], { env, fetch })).toEqual({ API_KEY: "v1" });
    const err = await fetchRecipeSecrets("s", ["API_KEY", "MISSING"], { env, fetch }).catch((e: Error) => e);
    expect(err).toBeInstanceOf(AwsError);
    expect((err as Error).message).toBe("secret s lacks MISSING");
  });

  it("reports the AWS error type and status, never the body", async () => {
    const { fetch } = fakeFetch({
      "GET http://169.254.170.2/creds": creds,
      "POST https://secretsmanager.us-east-1.amazonaws.com/": () => ({ status: 400, json: { __type: "com.amazonaws#AccessDeniedException", message: "secret-ish detail" } }),
    });
    const err = (await getSecretString("s", { env, fetch }).catch((e: Error) => e)) as Error;
    expect(err.message).toBe("GetSecretValue s returned HTTP 400 AccessDeniedException");
  });
});
