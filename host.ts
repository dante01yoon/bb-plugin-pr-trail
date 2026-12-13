// Runs on the machine the thread runs on, so `gh` uses that machine's login.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_defineHostEntry } from "@get-bb/plugin-sdk/host";
import { hostContract } from "./contract.js";
import { GRAPHQL_BATCH_SIZE, buildQuery, parseResponse } from "./src/graphql.js";
import type { PrLookup } from "./src/status.js";

const GH_TIMEOUT_MS = 20_000;
const GH_MAX_BUFFER = 8 * 1024 * 1024;

interface GhResult {
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
}

function runGh(args: string[], signal: AbortSignal): Promise<GhResult> {
  return new Promise((resolve) => {
    execFile(
      "gh",
      args,
      { timeout: GH_TIMEOUT_MS, maxBuffer: GH_MAX_BUFFER, signal, env: { ...process.env, GH_PROMPT_DISABLED: "1" } },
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

export default experimental_defineHostEntry({
  contract: hostContract,
  handlers: {
    async readPullRequests({ hostname, refs }, context) {
      const lookups: (PrLookup | null)[] = [];
      let rateLimit: { remaining: number; resetAt: string } | null = null;
      let warning: string | null = null;
      const directory = await mkdtemp(join(tmpdir(), "pr-trail-"));
      try {
        for (let start = 0; start < refs.length; start += GRAPHQL_BATCH_SIZE) {
          const batch = refs.slice(start, start + GRAPHQL_BATCH_SIZE);
          const input = join(directory, `query-${start}.json`);
          await writeFile(input, JSON.stringify({ query: buildQuery(batch) }), { mode: 0o600 });
          const result = await runGh(["api", "graphql", "--hostname", hostname, "--input", input], context.signal);
          if (result.missing) {
            return { ok: false as const, message: "GitHub CLI (gh) is not installed on this machine.", rateLimited: false };
          }
          let body: unknown = null;
          try {
            body = JSON.parse(result.stdout);
          } catch {
            body = null;
          }
          // `gh api` exits 1 when the response carries any error, even a partial NOT_FOUND.
          if (body === null) {
            const message = firstLine(result.stderr) || `gh exited with code ${result.code ?? "unknown"}`;
            return { ok: false as const, message, rateLimited: /rate limit/i.test(message) };
          }
          const parsed = parseResponse(body, batch);
          if (parsed.lookups.every((lookup) => lookup === null) && parsed.error !== null) {
            return { ok: false as const, message: parsed.error, rateLimited: /rate limit/i.test(parsed.error) };
          }
          lookups.push(...parsed.lookups);
          rateLimit = parsed.rateLimit ?? rateLimit;
          warning ??= parsed.error;
        }
      } finally {
        await rm(directory, { recursive: true, force: true });
      }
      return { ok: true as const, lookups, rateLimit, warning };
    },
  },
});
