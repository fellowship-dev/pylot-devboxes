import { describe, expect, it } from "vitest";
import { cdkArgs, CDK_CLI_VERSION, claudeTokenError, codexAuthError } from "./onboard.js";

const tokens = { access_token: "a", refresh_token: "r", id_token: "i", account_id: "x" };

describe("onboard helpers", () => {
  it("pins aws-cdk and silences its notices", () => {
    expect(cdkArgs("deploy", "--app", "/a")).toEqual(["--yes", `aws-cdk@${CDK_CLI_VERSION}`, "deploy", "--app", "/a", "--no-notices"]);
  });

  it("accepts setup-token tokens only", () => {
    expect(claudeTokenError("sk-ant-oat01-" + "aZ0_-".repeat(19))).toBeUndefined();
    expect(claudeTokenError("")).toBe("no token given");
    expect(claudeTokenError("sk-ant-api03-" + "a".repeat(95))).toMatch(/API keys are not supported/);
    // A paste cut at an 80-column wrap.
    expect(claudeTokenError("sk-ant-oat01-" + "a".repeat(67))).toMatch(/not a whole `claude setup-token` token/);
    expect(claudeTokenError("sk-ant-oat01-" + "a".repeat(50) + " " + "b".repeat(44))).toMatch(/not a whole/);
  });

  it("accepts genuine managed ChatGPT logins only (provision-native-auth rules)", () => {
    expect(codexAuthError(JSON.stringify({ auth_mode: "chatgpt", tokens }))).toBeUndefined();
    expect(codexAuthError("{")).toMatch(/valid JSON/);
    expect(codexAuthError(JSON.stringify({ auth_mode: "apikey", tokens }))).toMatch(/not a ChatGPT login/);
    expect(codexAuthError(JSON.stringify({ auth_mode: "chatgpt", OPENAI_API_KEY: "sk", tokens }))).toMatch(/not a ChatGPT login/);
    expect(codexAuthError(JSON.stringify({ auth_mode: "chatgpt", tokens: { ...tokens, id_token: " " } }))).toMatch(/no genuine refresh/);
    expect(codexAuthError(JSON.stringify({ auth_mode: "chatgpt", tokens: { ...tokens, refresh_token: "devbox-no-refresh" } }))).toMatch(/no genuine refresh/);
  });
});
