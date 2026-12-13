import { parsePullRequestUrl, type PullRequestRef } from "./pr-url.js";

/** The fields of a completed `commandExecution` thread item that detection reads. */
export interface CommandItem {
  type: "commandExecution";
  command: string;
  exitCode?: number | null;
  aggregatedOutput?: string | null;
}

// `gh pr create` as a command word: at the start, or after a shell separator,
// a subshell, `env`/`time`-style prefixes, or a quote from `bash -lc '...'`.
const GH_PR_CREATE = /(?:^|[\s;&|('"`])gh\s+(?:-R\s+\S+\s+|--repo[=\s]\S+\s+)?pr\s+create(?=\s|$|['"`);&|])/;

/** True when the command runs `gh pr create`, not when it only mentions it. */
export function runsGhPrCreate(command: string): boolean {
  return GH_PR_CREATE.test(command);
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
