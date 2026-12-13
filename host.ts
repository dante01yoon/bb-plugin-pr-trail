// Runs on the machine the thread runs on, so `gh` uses that machine's login.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.js";
import { buildQuery, parseResponse } from "./src/graphql.js";

// Under the host RPC's 30-second call deadline.
const GH_TIMEOUT_MS = 20_000;
const GH_MAX_BUFFER = 8 * 1024 * 1024;

interface GhResult {
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
}

/**
 * gh sends GH_ENTERPRISE_TOKEN to every non-github.com host. Keep it only when GH_HOST
 * names this host, so one Enterprise server's token never reaches another; other
 * hosts use gh's stored per-host login.
 */
export function ghEnv(hostname: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...env, GH_PROMPT_DISABLED: "1" };
  if (hostname !== "github.com" && env.GH_HOST?.toLowerCase() !== hostname) {
    delete next.GH_ENTERPRISE_TOKEN;
    delete next.GITHUB_ENTERPRISE_TOKEN;
  }
  return next;
}

function runGh(args: string[], env: NodeJS.ProcessEnv, signal: AbortSignal): Promise<GhResult> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      args,
      { timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER, signal, env },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === "number" ? error.code : null;
        resolve({ code, stdout, stderr, missing: error !== null && error.code === "ENOENT" });
      },
    );
  });
}

function firstLine(text: string): string {
  return text.split("\n").map((line) => line.trim()).find((line) => line !== "") ?? "";
}

const isRateLimit = (message: string) => /rate limit/i.test(message);

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    // One aliased GraphQL request for up to GRAPHQL_BATCH_SIZE PRs on one GitHub host.
    // The server allowlists `hostname` before calling, so a PR URL cannot send this
    // machine's gh credentials to an arbitrary host.
    async readPullRequests({ hostname, refs }, context) {
      const directory = await mkdtemp(join(tmpdir(), "pr-trail-"));
      try {
        const input = join(directory, "query.json");
        await writeFile(input, JSON.stringify({ query: buildQuery(refs) }), { mode: 0o600 });
        const result = await runGh(
          ["api", "graphql", "--hostname", hostname, "--input", input],
          ghEnv(hostname, process.env),
          context.signal,
        );
        if (result.missing) {
          return { ok: false as const, message: "GitHub CLI (gh) is not installed on this machine.", rateLimited: false };
        }
        let body: unknown = null;
        try {
          body = JSON.parse(result.stdout);
        } catch {
          body = null;
        }
        // `gh api` exits 1 whenever the response carries an error, even a partial NOT_FOUND.
        if (body === null) {
          const message = firstLine(result.stderr) || `gh exited with code ${result.code ?? "unknown"}`;
          return { ok: false as const, message, rateLimited: isRateLimit(message) };
        }
        const parsed = parseResponse(body, refs);
        if (parsed.lookups.every((lookup) => lookup === null) && parsed.error !== null) {
          return { ok: false as const, message: parsed.error, rateLimited: isRateLimit(parsed.error) };
        }
        return { ok: true as const, lookups: parsed.lookups, rateLimit: parsed.rateLimit, warning: parsed.error };
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
    },
  },
});
