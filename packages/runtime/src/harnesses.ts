import type { AgentHarness, HarnessId, Spawner } from "@pylot-devboxes/core";
import { createClaudeHarness } from "@pylot-devboxes/harness-claude";
import { createCodexHarness, type CodexProxyBackend } from "@pylot-devboxes/harness-codex";

export type { CodexProxyBackend };

/** What the runtime hands every harness factory. */
export interface HarnessFactoryOptions {
  spawn: Spawner;
  codexProxyBackend?: CodexProxyBackend;
}

/** Every harness the runtime can run. Adding one = one package + one line here. */
export const HARNESSES: Partial<Record<HarnessId, (opts: HarnessFactoryOptions) => AgentHarness>> = {
  claude: ({ spawn }) => createClaudeHarness({ spawn }),
  codex: ({ spawn, codexProxyBackend }) => createCodexHarness({ spawn, proxyBackend: codexProxyBackend }),
};
