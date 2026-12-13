import { parsePullRequestUrl, type PullRequestRef } from "./pr-url.js";

/** The fields of a completed `commandExecution` thread item that detection reads. */
export interface CommandItem {
  type: "commandExecution";
  command: string;
  exitCode?: number | null;
  aggregatedOutput?: string | null;
}

// `gh pr create` as a command word: at the start, after whitespace, a shell
// separator or a subshell, or as the script of `bash -c '...'` / `sh -lc "..."`.
const GH_PR_CREATE = /(?:^|[\s;&|(]|\s-[a-z]*c\s+['"])gh\s+(?:-R\s+\S+\s+|--repo[=\s]\S+\s+)?pr\s+create(?=\s|$|['"`);&|])/;
/**
 * Blank out the inside of quoted strings so a mention such as
 * `echo "then gh pr create"` cannot match, but keep the quoted script of
 * `sh -c '...'` / `bash -lc "..."`, which the shell does run.
 */
function blankQuoted(command: string): string {
  let out = "";
  let quote: string | null = null;
  let keep = false;
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === null) {
      if (ch === "'" || ch === '"') {
        quote = ch;
        keep = /(?:^|\s)-[a-z]*c\s+$/.test(command.slice(0, i));
      }
      out += ch;
    } else if (ch === quote && command[i - 1] !== "\\") {
      quote = null;
      out += ch;
    } else {
      out += keep ? ch : " ";
    }
  }
  return out;
}

/** True when the command runs `gh pr create`, not when it only mentions it. */
export function runsGhPrCreate(command: string): boolean {
  return GH_PR_CREATE.test(blankQuoted(command));
}

/**
 * Pull requests a completed command created. Conservative on purpose: the
 * command must run `gh pr create` and exit 0, and a URL counts only when it
 * sits alone on its own output line, which is how `gh pr create` prints it.
 * URLs inside logs, echo text, or `gh pr list` tables are ignored.
 */
export function detectCreatedPullRequests(item: CommandItem): PullRequestRef[] {
  if (item.exitCode !== 0) return [];
  if (!runsGhPrCreate(item.command)) return [];
  const output = item.aggregatedOutput ?? "";
  const found = new Map<string, PullRequestRef>();
  for (const line of output.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!/^https?:\/\/\S+$/.test(trimmed)) continue;
    const ref = parsePullRequestUrl(trimmed);
    if (ref !== null && trimmed.replace(/\/$/, "") === ref.url) found.set(ref.url, ref);
  }
  return [...found.values()];
}
