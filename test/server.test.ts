import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import { afterEach, describe, expect, it } from "vitest";
import plugin from "../server.js";

const CREATED = "https://github.com/acme/widgets/pull/7";
const MANUAL = "https://github.com/acme/api/pull/12";

function commandEvent(seq: number, command: string, output: string, exitCode = 0) {
  return {
    id: `evt_${seq}`,
    seq,
    threadId: "thr_1",
    type: "item/completed",
    createdAt: 0,
    scope: { kind: "turn", turnId: "t1" },
    data: { item: { type: "commandExecution", id: `i${seq}`, command, aggregatedOutput: output, exitCode, cwd: "" } },
  };
}

function openStatus(url: string, title: string) {
  return {
    outcome: "found" as const,
    status: {
      url,
      title,
      state: "open" as const,
      headRefName: "feat",
      baseRefName: "main",
      updatedAt: "2026-12-13T00:00:00Z",
      checks: { state: "failing" as const, total: 3, failed: 1, pending: 0 },
      review: "none" as const,
      conflicts: false,
    },
  };
}

let dispose: (() => Promise<void>) | null = null;
afterEach(async () => {
  await dispose?.();
  dispose = null;
});

type HostReply = (refs: { url: string }[]) => unknown;
const okReply: HostReply = (refs) => ({
  ok: true,
  lookups: refs.map((ref) => openStatus(ref.url, `PR ${ref.url.split("/").pop()}`)),
  rateLimit: { remaining: 4900, resetAt: "2026-12-13T17:00:00Z" },
  warning: null,
});

async function setup(events: unknown[], reply: HostReply = okReply) {
  const listCalls: (string | undefined)[] = [];
  const hostCalls: { hostId: string; refs: { url: string }[] }[] = [];
  const { bb, harness } = createFakePluginHost({
    pluginId: "pr-trail",
    sdk: {
      threads: {
        events: {
          list: async ({ afterSeq }: { afterSeq?: string }) => {
            listCalls.push(afterSeq);
            return events.filter((e) => afterSeq === undefined || (e as { seq: number }).seq > Number(afterSeq));
          },
        },
        get: async () => ({ id: "thr_1", environmentId: null }),
        experimental_listDescendants: async () => ({ threads: [{ threadId: "thr_1", descendantIds: [] }] }),
        experimental_listAncestors: async () => ({ threads: [{ threadId: "thr_1", ancestorIds: [] }] }),
      },
      system: { config: async () => ({ primaryHostId: "host_main" }) },
      plugins: { getSettings: async () => ({ ok: true, schema: {}, values: { showPullRequest: true } }) },
    } as never,
    experimental_callHostRpc: async ({ input, hostId }) => {
      const { refs } = input as { refs: { url: string }[] };
      hostCalls.push({ hostId, refs });
      return reply(refs) as never;
    },
  });
  await plugin(bb);
  dispose = () => harness.lifecycle.dispose();
  return { harness, listCalls, hostCalls };
}

describe("pr-trail server", () => {
  it("lists PRs gh pr create made, with status from one batched host call", async () => {
    const { harness, hostCalls } = await setup([
      commandEvent(3, "gh pr create --fill", `Creating pull request\n${CREATED}\n`),
      commandEvent(5, "gh pr create --fill", "https://github.com/acme/widgets/pull/8\n", 1),
    ]);
    const result = await harness.behavior.runCli(["list", "--thread", "thr_1"]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("acme/widgets#7  Checks failing · PR 7");
    expect(result.stdout).not.toContain("#8");
    expect(hostCalls).toEqual([{ hostId: "host_main", refs: [expect.objectContaining({ url: CREATED })] }]);
  });

  it("scans only new events on later reads", async () => {
    const { harness, listCalls } = await setup([commandEvent(3, "gh pr create", CREATED)]);
    await harness.behavior.callRpc("threadPullRequests", { keys: ["thr_1"] });
    await harness.behavior.callRpc("threadPullRequests", { keys: ["thr_1"] });
    expect(listCalls).toEqual([undefined]);
  });

  it("adds and removes PRs by hand, and a removed PR stays hidden", async () => {
    const { harness } = await setup([commandEvent(3, "gh pr create", CREATED)]);
    const added = await harness.behavior.runCli(["add", `${MANUAL}/files`, "--thread", "thr_1"]);
    expect(added.stdout).toBe("Added: acme/api#12\n");
    expect((await harness.behavior.runCli(["add", MANUAL, "--thread", "thr_1"])).stdout).toBe(
      "Already listed: acme/api#12\n",
    );

    await harness.behavior.runCli(["remove", CREATED, "--thread", "thr_1"]);
    const rows = (await harness.behavior.callRpc("threadPullRequests", { keys: ["thr_1"] })) as Record<
      string,
      { prs: { url: string; source: string; status: unknown }[] }
    >;
    expect(rows.thr_1?.prs.map((pr) => [pr.url, pr.source])).toEqual([[MANUAL, "manual"]]);
  });

  it("rejects input that is not a pull request URL", async () => {
    const { harness } = await setup([]);
    const result = await harness.behavior.runCli(["add", "https://github.com/acme/api/issues/1", "--thread", "thr_1"]);
    expect(result.exitCode).not.toBe(0);
    expect(result.stderr).toContain("not a pull request URL");
  });

  it("registers PRs through the agent tool", async () => {
    const { harness } = await setup([]);
    const result = await harness.behavior.callAgentTool("pr_trail_add", { url: MANUAL }, { threadId: "thr_1" } as never);
    expect(JSON.stringify(result)).toContain("Added: acme/api#12");
  });

  it("never sends a PR on an unlisted host to gh", async () => {
    const { harness, hostCalls } = await setup([]);
    await harness.behavior.runCli(["add", "https://evil.example/acme/api/pull/1", "--thread", "thr_1"]);
    const result = await harness.behavior.runCli(["list", "--thread", "thr_1"]);
    expect(hostCalls).toEqual([]);
    expect(result.stdout).toContain("not an allowed GitHub host");
  });

  it("splits more than 40 PRs into several host calls", async () => {
    const { harness, hostCalls } = await setup([]);
    for (let n = 1; n <= 45; n++) await harness.behavior.runCli(["add", `${MANUAL.slice(0, -2)}${n}`, "--thread", "thr_1"]);
    await harness.behavior.runCli(["list", "--thread", "thr_1"]);
    expect(hostCalls.map((call) => call.refs.length)).toEqual([40, 5]);
  });

  it("backs off after a failed read instead of asking again", async () => {
    const { harness, hostCalls } = await setup([], () => ({ ok: false, message: "gh: not logged in", rateLimited: false }));
    await harness.behavior.runCli(["add", MANUAL, "--thread", "thr_1"]);
    const first = await harness.behavior.runCli(["list", "--thread", "thr_1"]);
    await harness.behavior.callRpc("threadPullRequests", { keys: ["thr_1"] });
    expect(first.stdout).toContain("gh: not logged in");
    expect(hostCalls).toHaveLength(1);
  });

  it("serves sidebar badges from cache without reading GitHub", async () => {
    const { harness, hostCalls } = await setup([]);
    await harness.behavior.runCli(["add", MANUAL, "--thread", "thr_1"]);
    const rows = (await harness.behavior.callRpc("threadBadges", { keys: ["thr_1"] })) as Record<string, { prs: unknown[] }>;
    expect(rows.thr_1?.prs).toHaveLength(1);
    expect(hostCalls).toEqual([]);
  });

  it("stops queued batches once GitHub reports a rate limit", async () => {
    const { harness, hostCalls } = await setup([], () => ({ ok: false, message: "API rate limit exceeded", rateLimited: true }));
    for (let n = 1; n <= 45; n++) await harness.behavior.runCli(["add", `${MANUAL.slice(0, -2)}${n}`, "--thread", "thr_1"]);
    await harness.behavior.runCli(["list", "--thread", "thr_1"]);
    expect(hostCalls).toHaveLength(1);
  });
});
