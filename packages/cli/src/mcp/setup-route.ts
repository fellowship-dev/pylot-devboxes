/**
 * Whether argv is local client setup, which bin.ts runs without reading the
 * operational YAML: `pylot [--region x] mcp install|doctor ...`, or help for
 * `pylot mcp`. Bare `pylot mcp` is the stdio server and never matches.
 */
export function isMcpSetupCommand(argv: string[]): boolean {
  const words: string[] = [];
  let help = false;
  for (let i = 0; i < argv.length && words.length < 2; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a === "--region") i++;
    else if (a === "--help" || a === "-h") help = true;
    else if (!a.startsWith("-")) words.push(a);
  }
  return words[0] === "mcp" && (words[1] === "install" || words[1] === "doctor" || (words.length === 1 && help));
}

/** `pylot [--region x] skills|fit ...`: offline commands, which never reads the operational YAML either. */
export function isOfflineCommand(argv: string[]): boolean {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") return false;
    if (a === "--region") i++;
    else if (!a.startsWith("-")) return a === "skills" || a === "fit";
  }
  return false;
}
