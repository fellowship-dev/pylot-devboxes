import { deepStrictEqual, strictEqual } from "node:assert";

export const OPEN_SEO_REVISION = "90ec204eea64ac7ee6347f01ddd50f3c8edbd246";

// In-memory adaptation of OpenSEO's src/client/features/reports/format.ts
// at OPEN_SEO_REVISION. MIT, Ben Senescu (see NOTICE). No checkout or eval.
const original = { ai: "AI", ga4: "GA4", gsc: "GSC", seo: "SEO", serp: "SERP" };
const additions = { api: "API", url: "URL" };
type Labels = Record<string, string>;

function reportKind(labels: Labels, skill: string | null, templateName: string | null = null) {
  if (templateName) return { label: templateName, template: true };
  if (!skill) return null;
  const sentence = skill.split(/[-_\s]+/).filter(Boolean)
    .map(word => labels[word.toLowerCase()] ?? word.toLowerCase()).join(" ");
  return { label: sentence.charAt(0).toUpperCase() + sentence.slice(1), template: false };
}

// Produce an applicable unified diff from the same entries used by the tests.
function renderPatch(updated: Labels) {
  const path = "src/client/features/reports/format.ts";
  const lines = Object.keys(updated).sort().map(key =>
    (Object.hasOwn(original, key) ? " " : "+") + `  ${key}: "${updated[key]}",`);
  return [
    `diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`,
    "@@ -3,7 +3,9 @@", " const ACRONYMS: Record<string, string> = {", ...lines, " };", "",
  ].join("\n");
}

export function replay(change: Labels = additions) {
  const skill = "seo-url-api";
  const before = reportKind(original, skill)?.label;
  strictEqual(before, "SEO url api", "Unexpected original formatter result");
  const updated = { ...original, ...change };
  const after = reportKind(updated, skill)?.label;
  strictEqual(after, "SEO URL API", "The patch did not fix the label");
  for (const labels of [original, updated]) {
    strictEqual(reportKind(labels, "ai-visibility-audit")?.label, "AI visibility audit");
    strictEqual(reportKind(labels, "seo_audit")?.label, "SEO audit");
    deepStrictEqual(reportKind(labels, skill, "Weekly"), { label: "Weekly", template: true });
    strictEqual(reportKind(labels, null), null);
  }
  return { mode: "replay", verified: true, repo: "every-app/open-seo", revision: OPEN_SEO_REVISION,
    before, after, patch: renderPatch(updated) };
}
