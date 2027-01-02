import { replay } from "./openseo-replay.js";
import type { Command } from "commander";
import type { Counts } from "./analytics.js";
import { ANALYTICS_INVITATION } from "./analytics-command.js";
import { cloudflareProfile, CLOUDFLARE_SETUP_URL } from "./doctor.js";
import { EXIT } from "./exit-codes.js";
import { liveTrialHolding, runLiveTrial } from "./live-trial.js";

export function registerTrial(program: Command, output: (text: string, status: number) => void, counts?: Counts) {
  program.command("try")
    .description("Replay a real OpenSEO edit locally, or start a paid Cloudflare task with --live --yes")
    .option("--json", "print the result and patch as JSON")
    .option("--live", "start a fresh claude-openseo devbox using your Cloudflare profile and model login")
    .option("--yes", "authorize one billable live task and teardown")
    .action(async (options: { json?: boolean; live?: boolean; yes?: boolean }) => {
      if (!!options.live !== !!options.yes) {
        output("Use try alone for a free replay. To authorize a paid Cloudflare task, use try --live --yes.\n", EXIT.USAGE);
        return;
      }
      if (options.live && cloudflareProfile() === "absent") {
        throw new Error(`No Cloudflare profile on this machine. Set up Cloudflare: ${CLOUDFLARE_SETUP_URL}`);
      }
      const result = !options.live ? replay() : counts ? await counts.around(liveTrialHolding) : await runLiveTrial();
      const intro = "boxId" in result
        ? `Cloudflare task ${result.turnId} · devbox ${result.boxId} stopped`
        : "Local replay of a real OpenSEO edit. No cloud or model calls.";
      const version = program.version();
      const summary = [
        intro, "", "Task: Fix the report label for seo-url-api.",
        `Before: ${result.before} (incorrect)`, `After:  ${result.after} (passed)`,
        "", result.patch, "Your checkout is unchanged.",
        "", ANALYTICS_INVITATION, "",
        ...("boxId" in result ? [] : [
          "Check your setup for live tasks:",
          version && /^\d+\.\d+\.\d+$/.test(version)
            ? `npx --yes pylot-cli@${version} doctor` : "pylot doctor",
        ]),
      ];
      output((options.json ? JSON.stringify(result) : summary.join("\n")) + "\n", EXIT.DONE);
    });
}
