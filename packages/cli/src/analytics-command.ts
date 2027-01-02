import type { Command } from "commander";
import { ANALYTICS_DISCLOSURE, ANALYTICS_ROW_DAYS, ANALYTICS_UNUSED_ID_DAYS, ANALYTICS_USEFUL_ID_DAYS, type AnalyticsDisclosure } from "@pylot-devboxes/core";
import { DELETE_ALL_MS, DELETE_ONE_MS, exampleBody, LOCAL_MS, mayStillSend, tookLonger, type Counts, type CountsStatus, type EnrollIo } from "./analytics.js";
import { EXIT } from "./exit-codes.js";
import { UserError } from "./ops/context.js";

/** `pylot devbox analytics`: what opt-in counts are, turning them on and off, and deleting what was sent. */

const DOCS = "https://github.com/fellowship-dev/pylot-devboxes/blob/main/openwiki/reference/usage-counts.md";

/** The static invitation used by help and `try`. Nothing asks, reminds or remembers that it was shown. */
export const ANALYTICS_INVITATION = "Usage counts for the Pylot maintainers are off by default. See the current choice with pylot devbox analytics status, or review and turn them on with pylot devbox analytics enable.";

/** Everything a person is shown before deciding. */
export function describeDisclosure(d: AnalyticsDisclosure, sample: string): string {
  return [
    "Usage counts tell the Pylot maintainers where first use fails. They are off unless you turn them on here.",
    "",
    `Who receives them: ${d.recipient}`,
    `Infrastructure:    ${d.infrastructure}`,
    `Sent to:           ${d.endpoint}`,
    `Format version:    ${d.schemaVersion}`,
    "What for:",
    ...d.purposes.map((p) => `  - ${p}`),
    `How long it is kept: ${d.retention}`,
    "",
    "What is sent: one summary of the current UTC day, after a command or MCP operation that changed it. All of it:",
    ...d.fields.map((f) => `  ${f}`),
    "",
    "For example:",
    `  ${sample}`,
    "",
    `Never sent: ${d.excludes.join("; ")}.`,
    `Network: ${d.network}.`,
    `The identifier is random and does not come from you or this machine. It is used for ${ANALYTICS_USEFUL_ID_DAYS} days counted from its first useful day, or for ${ANALYTICS_UNUSED_ID_DAYS} days if none is useful, so for at most 30. Then another one takes its place.`,
    ...d.limits,
    "Turn it off:              pylot devbox analytics disable",
    "Delete what was sent:     pylot devbox analytics delete",
    `More: ${DOCS}`,
    "",
  ].join("\n");
}

/** Why a choice that may be there does not count, for `status`. */
function offBecause(s: CountsStatus): string {
  if (s.problem) return ` (the endpoint ${s.problem})`;
  if (s.blocked) return ` (${s.blocked}, so nothing there is used)`;
  if (s.deleted) return " (the receiver said that this identifier was deleted)";
  if (s.foreign) return " (the choice kept here was copied from elsewhere, was changed, can be read by others, or was turned off by a delete that could not finish, so it does not count)";
  if (s.consent.state !== "renewal_required") return "";
  return ` (what you accepted on ${s.enrolled!.since.slice(0, 10)} has changed: ${s.consent.reason}). Nothing is recorded or sent until you enable again`;
}

/** Why the last change is not reported as done: what it could not rule out, or that it was late. Undefined when nothing can still be sent under what was in force before it, and that was so in time. */
const unsettled = ({ lingering, late }: Counts): string | undefined =>
  [...(lingering.length ? [mayStillSend(lingering)] : []), ...(late !== undefined ? [tookLonger(late)] : [])].join(" ") || undefined;

const HERE = `On this machine it takes at most ${LOCAL_MS / 1_000} seconds, counted from when its work on the counts begins, which is after the program has started. It exits 0 only if by then no other Pylot process can begin to send under the earlier choice or identifier; otherwise it says what it could not confirm and exits 1.`;

export interface AnalyticsCommandDeps {
  counts(): Counts;
  io(): EnrollIo;
  out: { write(s: string): void; error(s: string): void };
  action<A extends unknown[]>(fn: (...args: A) => Promise<number | void>): (...args: A) => Promise<void>;
}

export function registerAnalytics(parent: Command, { counts, io, out, action }: AnalyticsCommandDeps): void {
  const cmd = parent
    .command("analytics")
    .description("opt-in usage counts for the Pylot maintainers: off unless a person turns them on here")
    // Everything `enable` shows, for the published receiver, so that help needs no second wording.
    .addHelpText("after", () => `\n${describeDisclosure(ANALYTICS_DISCLOSURE, exampleBody(new Date()))}`);

  cmd
    .command("status")
    .description("whether usage counts are on, who receives them and what is kept on this machine; sends nothing")
    .action(
      action(async () => {
        const s = counts().status();
        const d = s.disclosure;
        const on = s.consent.state === "active" && !s.problem;
        const why = offBecause(s);
        out.write(`usage counts: ${on ? `on since ${s.enrolled!.since}` : `off${why}`}\n`);
        out.write(`recipient: ${d.recipient}\ninfrastructure: ${d.infrastructure}\nendpoint: ${d.endpoint}\nformat version: ${d.schemaVersion}\npurposes: ${d.purposes.join("; ")}\nretention: ${d.retention}\n`);
        if (s.enrolled) {
          const e = s.enrolled;
          out.write(`identifier: ${e.id}, created ${e.created}, used until ${e.lastDay}${e.earlier ? `; ${e.earlier} earlier kept so that delete covers them` : ""}\n`);
          out.write(`last sent: ${e.sentDay ? `for ${e.sentDay}` : "nothing yet"}\nkept on this machine: ${s.dir}\n`);
        } else if (s.foreign || s.deleted) out.write(`kept on this machine: ${s.dir}; to remove it: pylot devbox analytics disable\n`);
        else if (s.blocked) out.write(`kept on this machine: not known, because ${s.blocked}\n`);
        else if (!s.leftovers.length && !s.undeleted && !s.lingering.length) out.write("kept on this machine: nothing\n");
        if (s.leftovers.length) out.write(`kept on this machine: files of a command that is at work or was ended before it was done (${s.leftovers.join(", ")}); to remove them and see any deletion code in them: pylot devbox analytics disable${s.enrolled ? ", which also turns counts off" : ""}\n`);
        if (s.lingering.length) out.write(`kept until no process can send any more: ${s.lingering.map((l) => l.file).join(", ")}. ${mayStillSend(s.lingering)}\n`);
        if (s.undeleted) out.write(`kept for deletion: ${s.undeleted} code(s) the receiver has not confirmed (${s.dir}); run pylot devbox analytics delete\n`);
        out.write(on ? "turn off: pylot devbox analytics disable\n" : "see it: pylot devbox analytics preview; turn on: pylot devbox analytics enable\n");
      }),
    );

  cmd
    .command("preview")
    .description("print the exact body for today; sends nothing")
    .action(
      action(async () => {
        const c = counts();
        const p = c.preview();
        out.write(p.body + "\n");
        if (p.unread) out.error("An example, and not today's body: the current state could not be read right now, because another Pylot process is using it. The identifier is nobody's, and nothing was written or sent. Try again in a moment\n");
        else if (p.example) out.error("An example: usage counts are off, the identifier is nobody's, and nothing was written or sent. Turn them on: pylot devbox analytics enable\n");
        else out.error(`Nothing was sent by this command. ${p.empty ? "Nothing has been counted today, so nothing is sent until a command reaches a step" : "This is the body of today's request"}: POST ${c.disclosure.endpoint} with the headers host, content-type application/json, content-length, user-agent pylot-counts and connection close\n`);
      }),
    );

  cmd
    .command("enable")
    .description("read what is sent, to whom and for how long, and turn it on by typing a code; only a person at a terminal can")
    .addHelpText("after", "\nNeeds an interactive terminal. Refused in CI and in coding agents' environments. No flag, variable or file answers for you. What it shows: pylot devbox analytics --help")
    .action(
      action(async () => {
        const c = counts();
        const s = c.status(false);
        if (s.consent.state === "active" && !s.problem) {
          out.write(`usage counts are already on since ${s.enrolled!.since}; nothing changed\n`);
          return;
        }
        await c.enroll(io(), describeDisclosure);
        out.write("Usage counts are on. Turn them off at any time: pylot devbox analytics disable\n");
        const problem = unsettled(c); // One that began while the person was reading. Any other was refused before.
        if (problem) throw new UserError(problem);
      }),
    );

  cmd
    .command("disable")
    .description("turn usage counts off at once and remove everything kept about them on this machine")
    .addHelpText("after", `\n${HERE}`)
    .action(
      action(async () => {
        const c = counts();
        const r = c.disable();
        const problem = unsettled(c);
        if (!r.removed) {
          const { blocked } = c;
          out.write(`usage counts are off; ${blocked ? `${blocked}, so nothing there was used or touched` : "there was nothing to remove"}\n`);
          if (problem) throw new UserError(problem);
          return;
        }
        out.write(`Usage counts are off, and everything kept about them on this machine was removed${c.lingering.length ? `, except ${c.lingering.map((l) => l.file).join(", ")}` : ""}.\n`);
        if (r.codes.length) {
          out.write(`What was already sent expires on its own. To delete it now, run ${r.codes.length > 1 ? "these, one for each identifier you had" : "this"} (this is the only copy of the code${r.codes.length > 1 ? "s" : ""}):\n`);
          for (const code of r.codes) out.write(`  pylot devbox analytics delete --code ${code}\n`);
        }
        if (problem) throw new UserError(problem);
      }),
    );

  cmd
    .command("reset")
    .description("start over with a new random identifier that cannot be connected to the last one")
    .addHelpText("after", `\n${HERE}`)
    .action(
      action(async () => {
        const c = counts();
        const on = () => c.status(false).consent.state === "active";
        const { problem: refused } = c.status(false);
        if (refused) throw new UserError(`nothing was changed: the endpoint ${refused}`);
        if (!on()) throw new UserError("usage counts are off, so there is no identifier to reset");
        const r = c.reset();
        if (!on()) {
          // Whoever did that has shown or kept the codes it found. These are the ones found here.
          if (r) out.write(`To delete what was sent, if the command that turned counts off did not:\n${r.codes.map((code) => `  pylot devbox analytics delete --code ${code}\n`).join("")}`);
          throw new UserError([`usage counts were turned off meanwhile, so ${r?.id ? "the new identifier is not used" : "there is no identifier to reset"}.`, unsettled(c)].filter(Boolean).join(" "));
        }
        if (!r?.id) throw new UserError("another Pylot process is using the usage counts file, so nothing changed and the identifier is still the last one; try again");
        out.write(`New identifier: ${r.id}\nTo delete what was sent under the last one: pylot devbox analytics delete --code ${r.codes[0]}\nIf a summary was sent or tried under it, that code also stays on this machine until ${ANALYTICS_ROW_DAYS + 1} days after the UTC day of the last one, so that a plain delete covers it.\n`);
        const problem = unsettled(c);
        if (problem) throw new UserError(problem);
      }),
    );

  cmd
    .command("delete")
    .description("turn usage counts off and delete what was sent from the receiver; the codes stay on this machine until it confirms")
    .option("--code <code>", "a deletion code that disable, reset or delete printed")
    .addHelpText("after", `\n${HERE}\nThe receiver's answers come on top of that. Each request waits for at most ${DELETE_ONE_MS / 1_000} seconds, and all of them together for at most ${DELETE_ALL_MS / 1_000}. A code that is not confirmed by then is kept, so that you can run this again.`)
    .action(
      action(async (opts: { code?: string }) => {
        const code = opts.code?.trim().toLowerCase();
        const c = counts();
        let r: Awaited<ReturnType<Counts["delete"]>>;
        let problem: string | undefined;
        try {
          r = await c.delete((codes) => {
            out.write(`Usage counts are off. Asking the receiver to delete what was sent under ${codes.length > 1 ? "these codes" : "this code"}:\n`);
            for (const one of codes) out.write(`  ${one}\n`);
          }, code);
        } finally {
          problem = unsettled(c);
          if (problem) out.error(`error: ${problem}\n`);
        }
        const { leftovers } = c.status(false);
        const unasked = leftovers.length ? `a command that is at work or was ended before it was done has files in ${leftovers.join(", ")}, and nothing was asked about any deletion code in them: run pylot devbox analytics disable, which removes them and prints each code, and then pylot devbox analytics delete --code <code>` : undefined;
        if (!r) throw new UserError(unasked ?? "there is no identifier on this machine to delete by. If you turned counts off earlier, pass the code it printed: pylot devbox analytics delete --code <code>");
        if (unasked) out.error(`error: ${unasked}\n`);
        if (r.uncleared) out.error(`error: the receiver confirmed ${r.uncleared} deletion(s), but another Pylot process is using the usage counts file, so the code${r.uncleared > 1 ? "s are" : " is"} still kept on this machine: run pylot devbox analytics delete again\n`);
        if (!r.left && r.uncleared) return EXIT.FAILED;
        if (!r.left) {
          const s = c.status(false);
          out.write(`The receiver confirmed the deletion.${s.blocked || s.enrolled || s.deleted || s.foreign || s.undeleted || unasked || c.lingering.length ? "" : " Nothing about usage counts is left on this machine."}\n`);
          return problem || unasked ? EXIT.FAILED : EXIT.DONE;
        }
        out.error(`error: the receiver did not confirm the deletion (${r.status === undefined ? "no answer in time" : `HTTP ${r.status}`}). ${r.kept ? "Every code it did not confirm is kept on this machine: run pylot devbox analytics delete again later" : `Try again later: pylot devbox analytics delete --code ${code ?? "<code>"}`}\n`);
        return EXIT.FAILED;
      }),
    );
}
