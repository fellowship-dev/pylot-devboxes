import { describe, expect, it } from "vitest";
import { ConfigError, configPath, DEFAULT_LOG_RETENTION_DAYS, loadConfig, LOG_RETENTION_DAYS, parseLogRetentionDays, profileConfig, profilesOf, selectRegion, setConfigText, SETTABLE_KEYS, type ConfigEnvironment } from "./config.js";

function env(over: Partial<ConfigEnvironment> & { files?: Record<string, string> } = {}): ConfigEnvironment {
  const files = over.files ?? {};
  return { env: {}, home: "/home/u", cwd: "/work", readFile: (p) => files[p], ...over };
}
const FILE = "/home/u/.config/pylot-devboxes/config.yaml";

describe("loadConfig", () => {
  it("uses defaults when nothing is configured", () => {
    const c = loadConfig(env());
    expect(c.config).toEqual({ provider: "lambda-microvm", recipesDir: "/work/recipes" });
    expect(c.fileFound).toBe(false);
    expect(c.file).toBe(FILE);
    expect(c.sources.provider).toBe("default");
  });

  it("file overrides defaults and env overrides file", () => {
    const c = loadConfig(
      env({
        files: { [FILE]: "provider: microsandbox\nregion: eu-west-1\nbucket: from-file\nrecipesDir: /cfg/recipes\n" },
        env: { PYLOT_DEVBOXES_BUCKET: "from-env", AWS_REGION: "us-east-1", PYLOT_DEVBOXES_RECIPES: "rel" },
      }),
    );
    expect(c.config).toMatchObject({ provider: "microsandbox", region: "us-east-1", bucket: "from-env", recipesDir: "/work/rel" });
    expect(c.sources).toMatchObject({ provider: "file", region: "env", bucket: "env", recipesDir: "env" });
  });

  it("prefers the specific region variable over AWS_REGION", () => {
    const c = loadConfig(env({ env: { AWS_REGION: "us-east-1", PYLOT_DEVBOXES_REGION: "ap-south-1" } }));
    expect(c.config.region).toBe("ap-south-1");
  });

  it("honours XDG_CONFIG_HOME and PYLOT_DEVBOXES_CONFIG", () => {
    expect(configPath({ env: { XDG_CONFIG_HOME: "/x" }, home: "/h" })).toBe("/x/pylot-devboxes/config.yaml");
    expect(configPath({ env: { PYLOT_DEVBOXES_CONFIG: "/c.yaml", XDG_CONFIG_HOME: "/x" }, home: "/h" })).toBe("/c.yaml");
  });

  it("rejects unknown keys and providers", () => {
    expect(() => loadConfig(env({ files: { [FILE]: "secretKey: x\n" } }))).toThrow(/unknown key "secretKey"/);
    expect(() => loadConfig(env({ env: { PYLOT_DEVBOXES_PROVIDER: "fargate" } }))).toThrow(ConfigError);
  });

  it("maxConcurrent: number or string in the file, env wins, must be a non-negative integer", () => {
    expect(loadConfig(env({ files: { [FILE]: "maxConcurrent: 3\n" } })).config.maxConcurrent).toBe(3);
    expect(loadConfig(env({ files: { [FILE]: "maxConcurrent: 3\n" }, env: { PYLOT_DEVBOXES_MAX_CONCURRENT: "0" } })).config.maxConcurrent).toBe(0);
    expect(loadConfig(env()).config.maxConcurrent).toBeUndefined();
    expect(() => loadConfig(env({ env: { PYLOT_DEVBOXES_MAX_CONCURRENT: "-1" } }))).toThrow(/non-negative integer/);
    expect(() => loadConfig(env({ env: { PYLOT_DEVBOXES_MAX_CONCURRENT: "many" } }))).toThrow(ConfigError);
  });
});

const PROFILES = `provider: lambda-microvm
namespace: ns
recipesDir: /cfg/recipes
defaultRegion: us-east-1
regionOrder: [us-east-1, us-east-2]
regions:
  us-east-1:
    bucket: b1
    executionRoleArn: arn:e1
    brokerOperatorUrl: https://op1
    brokerDevboxUrl: https://dev1
    harnesses: [claude, codex]
    memoryQuotaMiB: 8192
  us-east-2:
    bucket: b2
    executionRoleArn: arn:e2
    brokerOperatorUrl: https://op2
    brokerDevboxUrl: https://dev2
    harnesses: [claude]
`;

describe("region profiles (U11)", () => {
  it("a legacy flat config is one implicit profile and selects exactly what it did before", () => {
    const c = loadConfig(env({ files: { [FILE]: "region: us-east-1\nbucket: b1\nexecutionRoleArn: arn:e1\n" } }));
    expect(c.config).toEqual({ provider: "lambda-microvm", recipesDir: "/work/recipes", region: "us-east-1", bucket: "b1", executionRoleArn: "arn:e1" });
    expect(profilesOf(c).map((p) => p.name)).toEqual(["us-east-1"]);
    const s = selectRegion(c);
    expect(s.config).toEqual(c.config);
    expect(s.profile).toMatchObject({ name: "us-east-1", region: "us-east-1", bucket: "b1" });
    expect(selectRegion(c, "us-east-1").config).toEqual(c.config);
    expect(selectRegion(c, "auto").auto).toBe(true);
  });

  it("PYLOT_DEVBOXES_REGION=auto with a flat config is --region auto: the single region, never a region named auto", () => {
    const withRegion = loadConfig(env({ files: { [FILE]: "region: us-east-2\nbucket: b2\nbrokerOperatorUrl: https://op2\n" }, env: { PYLOT_DEVBOXES_REGION: "auto" } }));
    expect(withRegion.config.region).toBe("us-east-2");
    const s = selectRegion(withRegion);
    expect(s).toMatchObject({ auto: true, pinned: false, profile: { name: "us-east-2" } });
    expect(s.config).toEqual(selectRegion(withRegion, "auto").config);
    // auto still lets AWS_REGION supply the region of a file without one.
    const without = loadConfig(env({ files: { [FILE]: "bucket: b1\n" }, env: { PYLOT_DEVBOXES_REGION: "auto" } }));
    expect(without.config.region).toBeUndefined();
    expect(selectRegion(without)).toMatchObject({ auto: true, profile: { name: "default" } });
    expect(selectRegion(without).config.region).toBeUndefined();
    const aws = loadConfig(env({ files: { [FILE]: "bucket: b1\n" }, env: { PYLOT_DEVBOXES_REGION: "auto", AWS_REGION: "us-east-1" } }));
    expect(selectRegion(aws)).toMatchObject({ auto: true, config: { region: "us-east-1" } });
  });

  it("PYLOT_DEVBOXES_CONFIG still points at a whole flat file", () => {
    const c = loadConfig(env({ env: { PYLOT_DEVBOXES_CONFIG: "/x/config-us-east-2.yaml" }, files: { "/x/config-us-east-2.yaml": "region: us-east-2\nbucket: b2\n" } }));
    expect(c.file).toBe("/x/config-us-east-2.yaml");
    expect(selectRegion(c).config).toMatchObject({ region: "us-east-2", bucket: "b2" });
  });

  it("loads named profiles in regionOrder and selects defaultRegion, --region or PYLOT_DEVBOXES_REGION", () => {
    const c = loadConfig(env({ files: { [FILE]: PROFILES } }));
    expect(profilesOf(c).map((p) => [p.name, p.region, p.harnesses])).toEqual([
      ["us-east-1", "us-east-1", ["claude", "codex"]],
      ["us-east-2", "us-east-2", ["claude"]],
    ]);
    expect(c.config).toMatchObject({ provider: "lambda-microvm", namespace: "ns", region: "us-east-1", bucket: "b1", brokerDevboxUrl: "https://dev1" });
    expect(selectRegion(c).profile.name).toBe("us-east-1");
    expect(selectRegion(c, "us-east-2").config).toMatchObject({ region: "us-east-2", bucket: "b2", brokerOperatorUrl: "https://op2", namespace: "ns", recipesDir: "/cfg/recipes" });
    expect(selectRegion(c, "us-east-2").pinned).toBe(true);
    const e = loadConfig(env({ files: { [FILE]: PROFILES }, env: { PYLOT_DEVBOXES_REGION: "us-east-2" } }));
    expect(selectRegion(e)).toMatchObject({ pinned: true, profile: { name: "us-east-2" } });
    expect(selectRegion(e, "us-east-1").profile.name).toBe("us-east-1");
    expect(() => selectRegion(c, "eu-west-1")).toThrow(/no region profile "eu-west-1".*us-east-1, us-east-2/);
  });

  it("AWS_REGION selects a matching profile; without one it is a clear error, never a silent mismatch", () => {
    const ok = loadConfig(env({ files: { [FILE]: PROFILES }, env: { AWS_REGION: "us-east-2" } }));
    expect(selectRegion(ok)).toMatchObject({ pinned: false, profile: { name: "us-east-2", bucket: "b2" } });
    const bad = loadConfig(env({ files: { [FILE]: PROFILES }, env: { AWS_REGION: "eu-west-1" } }));
    expect(() => selectRegion(bad)).toThrow(ConfigError);
    expect(() => selectRegion(bad)).toThrow(/AWS_REGION=eu-west-1 matches no region profile/);
    // An explicit --region wins over the environment.
    expect(selectRegion(bad, "us-east-1").profile.name).toBe("us-east-1");
  });

  it("legacy flat file: AWS_REGION moving region away from the file's bucket and broker is refused (config.ts:79)", () => {
    const c = loadConfig(env({ files: { [FILE]: "region: us-east-1\nbucket: b1\nbrokerOperatorUrl: https://op1\n" }, env: { AWS_REGION: "us-east-2" } }));
    expect(() => selectRegion(c)).toThrow(/AWS_REGION=us-east-2 does not match region us-east-1 of bucket, brokerOperatorUrl/);
    // The same region, or a fully env-configured region, is fine.
    expect(selectRegion(loadConfig(env({ files: { [FILE]: "region: us-east-1\nbucket: b1\n" }, env: { AWS_REGION: "us-east-1" } }))).config.region).toBe("us-east-1");
    expect(selectRegion(loadConfig(env({ files: { [FILE]: "bucket: b1\n" }, env: { AWS_REGION: "us-east-2" } }))).config.region).toBe("us-east-2");
  });

  it("rejects malformed profiles and mixing flat region keys with regions", () => {
    const bad = (doc: string) => () => loadConfig(env({ files: { [FILE]: doc } }));
    expect(bad("bucket: x\nregions:\n  us-east-1: { bucket: y }\n")).toThrow(/"bucket" belongs under regions/);
    expect(bad("regions:\n  us-east-1: { secretKey: y }\n")).toThrow(/regions.us-east-1: unknown key "secretKey"/);
    expect(bad("regions:\n  us-east-1: { harnesses: [gemini] }\n")).toThrow(/harnesses/);
    expect(bad("regions:\n  us-east-1: { memoryQuotaMiB: -1 }\n")).toThrow(/memoryQuotaMiB/);
    expect(bad("defaultRegion: us-west-2\nregions:\n  us-east-1: { bucket: y }\n")).toThrow(/defaultRegion "us-west-2"/);
    expect(bad("regionOrder: [us-west-2]\nregions:\n  us-east-1: { bucket: y }\n")).toThrow(/regionOrder/);
    expect(bad("defaultRegion: us-east-1\n")).toThrow(/need regions/);
    expect(() => loadConfig(env({ files: { [FILE]: PROFILES }, env: { PYLOT_DEVBOXES_BUCKET: "x" } }))).toThrow(/PYLOT_DEVBOXES_BUCKET.*regions/);
  });

  it("profileConfig flattens a profile over the shared keys", () => {
    const c = loadConfig(env({ files: { [FILE]: PROFILES } }));
    const p2 = profilesOf(c)[1]!;
    expect(profileConfig(c, p2)).toEqual({
      provider: "lambda-microvm",
      namespace: "ns",
      recipesDir: "/cfg/recipes",
      region: "us-east-2",
      bucket: "b2",
      executionRoleArn: "arn:e2",
      brokerOperatorUrl: "https://op2",
      brokerDevboxUrl: "https://dev2",
    });
  });
});

describe("workloadSecretPrefix", () => {
  it("is a per-region stack output from the file only: the environment cannot move it and config set refuses it", () => {
    const flat = loadConfig(env({ files: { [FILE]: "namespace: ns\nworkloadSecretPrefix: ns/workloads/team-a/\n" }, env: { PYLOT_DEVBOXES_WORKLOAD_SECRET_PREFIX: "ns/harness/" } }));
    expect(flat.config.workloadSecretPrefix).toBe("ns/workloads/team-a/");
    expect(flat.sources.workloadSecretPrefix).toBe("file");
    const withProfiles = loadConfig(env({ files: { [FILE]: PROFILES.replace("    bucket: b2\n", "    bucket: b2\n    workloadSecretPrefix: ns/workloads/recipes/\n") } }));
    expect(profileConfig(withProfiles, profilesOf(withProfiles)[1]!).workloadSecretPrefix).toBe("ns/workloads/recipes/");
    expect(profileConfig(withProfiles, profilesOf(withProfiles)[0]!)).not.toHaveProperty("workloadSecretPrefix");
    expect(() => loadConfig(env({ files: { [FILE]: PROFILES + "workloadSecretPrefix: ns/workloads/recipes/\n" } }))).toThrow(/belongs under regions/);
    expect(() => setConfigText("", "workloadSecretPrefix", "ns/harness/")).toThrow(/written by pylot devbox init/);
  });
});

describe("telemetry setting", () => {
  it("is off and absent unless configured; file or env enable it", () => {
    // Unset means the default, which is on (metadata capture); the CLI treats only an explicit false as off.
    expect(loadConfig(env()).config.telemetry).toBeUndefined();
    const file = loadConfig(env({ files: { [FILE]: "telemetry: true\n" } }));
    expect(file.config.telemetry).toBe(true);
    expect(file.sources.telemetry).toBe("file");
    const envOff = loadConfig(env({ files: { [FILE]: "telemetry: true\n" }, env: { PYLOT_DEVBOXES_TELEMETRY: "false" } }));
    expect(envOff.config.telemetry).toBe(false);
    expect(envOff.sources.telemetry).toBe("env");
    expect(loadConfig(env({ env: { PYLOT_DEVBOXES_TELEMETRY: "1" } })).config.telemetry).toBe(true);
    expect(() => loadConfig(env({ env: { PYLOT_DEVBOXES_TELEMETRY: "sometimes" } }))).toThrow(ConfigError);
  });

  it("setConfigText sets shared keys, keeps comments and profiles, and refuses regional keys", () => {
    expect(setConfigText(undefined, "telemetry", "true")).toBe("telemetry: true\n");
    const profiled = "# keep me\nregions:\n  us-east-1:\n    bucket: b\n";
    const next = setConfigText(profiled, "telemetry", "on");
    expect(next).toContain("# keep me");
    expect(next).toContain("bucket: b");
    expect(loadConfig(env({ files: { [FILE]: next } })).config.telemetry).toBe(true);
    expect(setConfigText("maxConcurrent: 3\n", "maxConcurrent", "7")).toBe("maxConcurrent: 7\n");
    expect(() => setConfigText(undefined, "bucket", "x")).toThrow(/pylot devbox init/);
    expect(() => setConfigText(undefined, "nope", "x")).toThrow(ConfigError);
    expect(() => setConfigText(undefined, "telemetry", "perhaps")).toThrow(ConfigError);
    expect(() => setConfigText("- a\n", "telemetry", "true")).toThrow(/mapping/);
  });
});

describe("logRetentionDays setting (issue #4)", () => {
  it("is absent unless configured (the CLI then applies DEFAULT_LOG_RETENTION_DAYS); file and env set it; env wins", () => {
    expect(DEFAULT_LOG_RETENTION_DAYS).toBe(30);
    expect(loadConfig(env()).config.logRetentionDays).toBeUndefined();
    const file = loadConfig(env({ files: { [FILE]: "logRetentionDays: 14\n" } }));
    expect(file.config.logRetentionDays).toBe(14);
    expect(file.sources.logRetentionDays).toBe("file");
    const fromEnv = loadConfig(env({ files: { [FILE]: "logRetentionDays: 14\n" }, env: { PYLOT_DEVBOXES_LOG_RETENTION_DAYS: "0" } }));
    expect(fromEnv.config.logRetentionDays).toBe(0);
    expect(fromEnv.sources.logRetentionDays).toBe("env");
    expect(loadConfig(env({ files: { [FILE]: "logRetentionDays: \"365\"\n" } })).config.logRetentionDays).toBe(365);
  });

  it("accepts only 0 or a value CloudWatch's PutRetentionPolicy accepts", () => {
    for (const ok of [0, ...LOG_RETENTION_DAYS]) expect(parseLogRetentionDays(String(ok))).toBe(ok);
    for (const bad of ["31", "-1", "1.5", "", "forever", "3654"]) expect(() => parseLogRetentionDays(bad)).toThrow(ConfigError);
    expect(() => loadConfig(env({ files: { [FILE]: "logRetentionDays: 31\n" } }))).toThrow(/logRetentionDays must be 0 .* or one of 1, 3, 5/);
    expect(() => loadConfig(env({ env: { PYLOT_DEVBOXES_LOG_RETENTION_DAYS: "45" } }))).toThrow(ConfigError);
  });

  it("is settable with config set, stored as a number", () => {
    expect(SETTABLE_KEYS).toContain("logRetentionDays");
    const text = setConfigText(undefined, "logRetentionDays", "90");
    expect(text).toBe("logRetentionDays: 90\n");
    expect(loadConfig(env({ files: { [FILE]: text } })).config.logRetentionDays).toBe(90);
    expect(() => setConfigText(undefined, "logRetentionDays", "10")).toThrow(ConfigError);
  });
});
