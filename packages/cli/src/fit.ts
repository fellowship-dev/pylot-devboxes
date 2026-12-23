import { Argument, Command, Option } from "commander";
import { EXIT } from "./exit-codes.js";

// These are independent recipe profiles. Combining capabilities across two
// profiles would, for example, grant an agent login to a fixture-only image.
// `evidence` names what each profile was measured on. A version in it dates
// the measurement and does not track the version of this CLI.
const profiles = {
  lambda: { evidence: "measured on CLI 2.9.0 / broker API 3", minutes: 480,
    features: ["guest-claude", "guest-codex", "private-git", "pinned", "browser", "forward", "files", "memory", "turns"] },
  cloudflare: { evidence: "measured on the 0.4.0 Claude preview / default lease", minutes: 12,
    features: ["guest-claude", "pinned"] },
  "cloudflare-rails": { evidence: "source fixture / default lease", minutes: 12,
    features: ["pinned", "browser", "files"] },
  sprites: { evidence: "source companion / Rails checkpoint trial", minutes: null,
    features: ["host-claude", "browser", "files", "turns"] },
  microsandbox: { evidence: "Linux KVM / SDK 0.7.8 CI guest, resident pause only", minutes: null,
    features: ["memory"] },
} satisfies Record<string, { evidence: string; minutes: number | null; features: string[] }>;

const remedies = {
  "guest-claude": "Select a guest Claude profile with a dedicated setup login.",
  "guest-codex": "Select a guest Codex profile with managed subscription renewal.",
  "host-claude": "Select the host Claude probe profile and keep the controller online.",
  "private-git": "Select a profile with scoped repository access.",
  pinned: "Verify the checkout revision before starting.",
  browser: "Use a recipe with an in-guest Chromium walk.",
  forward: "Select a profile that forwards the application port.",
  files: "Select a prepared image or checkpoint with disk restore.",
  memory: "Require a suspended process resume. A fresh disk fork loses running services.",
  turns: "Select a profile with durable turn accounting.",
  fresh: "Verify the image digest against the requested revision online.",
};

type Feature = keyof typeof remedies;
type Profile = keyof typeof profiles;
type Requirements = { require: Feature[]; minutes?: string; json?: boolean };

export function fitCommand(program: Command, report: (text: string, code: number) => void) {
  return program.command("fit")
    .description("compare declared requirements offline, without checking account readiness or starting a box")
    .addArgument(new Argument("<profile>").choices(Object.keys(profiles)))
    .addOption(new Option("--require <features...>", "required capabilities").choices(Object.keys(remedies)).makeOptionMandatory())
    .option("--minutes <n>", "minimum lease in whole minutes")
    .option("--json", "print declared capabilities and first mismatch")
    .action((profile: Profile, opts: Requirements, command: Command) => {
      if (opts.minutes !== undefined && (!/^[1-9]\d*$/.test(opts.minutes) || !Number.isSafeInteger(Number(opts.minutes)))) {
        command.error("--minutes needs a positive whole number", { exitCode: EXIT.USAGE });
      }
      if (new Set(opts.require.filter(key => key.includes("-claude") || key === "guest-codex")).size > 1) {
        command.error("choose one agent location and login", { exitCode: EXIT.USAGE });
      }
      const available = profiles[profile];
      const features: readonly string[] = available.features;
      const missing = opts.require.find(key => !features.includes(key));
      const minutes = opts.minutes === undefined ? null : Number(opts.minutes);
      const failure = missing ? { requirement: missing, remedy: remedies[missing] } :
        minutes !== null && (available.minutes === null || available.minutes < minutes)
          ? { requirement: "minutes", remedy: "Verify a lease of at least " + minutes + " minutes on the selected recipe." }
          : null;
      const result = { profile, available, required: opts.require, minutes, failure, offline: true };
      const heading = profile + " (" + available.evidence + ", offline): ";
      report(opts.json ? JSON.stringify(result) + "\n" : heading + (failure
        ? failure.requirement + " unavailable or unverified. " + failure.remedy
        : "declared requirements match. Verify the actual recipe and account before launch.") + "\n",
        failure ? EXIT.USAGE : EXIT.DONE);
    });
}
