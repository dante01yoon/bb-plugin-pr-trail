import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, rpcContract, threadTag, type ThreadPr, type ThreadPrs } from "./contract.js";
import { RateGate, StatusCache } from "./src/cache.js";
import { parsePullRequestUrl, shortName, type PullRequestRef } from "./src/pr-url.js";
import { describeStatus, shortStatus } from "./src/display.js";
import {
  EMPTY_RECORD,
  SCAN_PAGE_SIZE,
  addPr,
  removePr,
  scanEvents,
  type EventRow,
  type ThreadRecord,
} from "./src/thread-record.js";

export { rpcContract };

const SCAN_DEBOUNCE_MS = 2_000;
const FIRST_READ_BUDGET_MS = 8_000;
const WATCH_INTERVAL_MS = 60_000;
const MAX_CHILD_THREADS = 50;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => (clearTimeout(timer), resolve()), { once: true });
  });
}

function withBudget<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  return Promise.race([work, sleep(ms).then(() => undefined)]);
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    includeChildThreads: {
      type: "boolean",
      label: "Include child threads",
      description: "List pull requests opened by a thread's child threads under the parent too.",
      default: true,
    },
  });

  const cache = new StatusCache();
  const gate = new RateGate();
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const disposed = new AbortController();
  bb.onDispose(() => disposed.abort());

  // ---------- per-thread records ----------

  const recordKey = (threadId: string) => `thread:${threadId}`;
  const loadRecord = async (threadId: string): Promise<ThreadRecord> =>
    (await bb.storage.kv.get<ThreadRecord>(recordKey(threadId))) ?? EMPTY_RECORD;
  const saveRecord = (threadId: string, record: ThreadRecord) => bb.storage.kv.set(recordKey(threadId), record);

  // One writer per thread: scans, CLI writes and removals queue behind each other.
  const locks = new Map<string, Promise<unknown>>();
  function withThread<T>(threadId: string, work: () => Promise<T>): Promise<T> {
    const previous = locks.get(threadId) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.catch(() => undefined);
    locks.set(threadId, settled);
    void settled.then(() => {
      if (locks.get(threadId) === settled) locks.delete(threadId);
    });
    return next;
  }

  async function invalidateThreadAndAncestors(threadId: string): Promise<void> {
    const tags = [threadTag(threadId)];
    try {
      const { threads } = await bb.sdk.threads.experimental_listAncestors({ threadIds: [threadId] });
      for (const id of threads[0]?.ancestorIds ?? []) tags.push(threadTag(id));
    } catch {
      // Ancestors are a nicety; the thread's own tag is enough to stay correct.
    }
    bb.rpc.experimental_invalidate(tags);
  }

  /** Read new `item/completed` events since the saved cursor. Never a full rescan. */
  function scan(threadId: string): Promise<ThreadRecord> {
    return withThread(threadId, async () => {
      const record = await loadRecord(threadId);
      const result = await scanEvents(
        record,
        async (afterSeq) =>
          (await bb.sdk.threads.events.list({
            threadId,
            types: ["item/completed"],
            ...(afterSeq === null ? {} : { afterSeq: String(afterSeq) }),
            limit: String(SCAN_PAGE_SIZE),
          })) as readonly EventRow[],
        Date.now(),
      );
      if (result.record !== record) await saveRecord(threadId, result.record);
      if (result.added.length > 0) {
        bb.log.info(`detected ${result.added.length} new pull request(s) in ${threadId}`);
        void invalidateThreadAndAncestors(threadId);
      }
      if (result.more) scheduleScan(threadId, 0);
      return result.record;
    });
  }

  const pendingScans = new Map<string, ReturnType<typeof setTimeout>>();
  function scheduleScan(threadId: string, delay = SCAN_DEBOUNCE_MS): void {
    if (disposed.signal.aborted || pendingScans.has(threadId)) return;
    pendingScans.set(
      threadId,
      setTimeout(() => {
        pendingScans.delete(threadId);
        scan(threadId).catch((error: unknown) => bb.log.warn(`scan of ${threadId} failed: ${String(error)}`));
      }, delay),
    );
  }
  bb.onDispose(() => {
    for (const timer of pendingScans.values()) clearTimeout(timer);
    pendingScans.clear();
  });

  bb.events.on("experimental_thread.events", ({ thread }) => scheduleScan(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    void bb.storage.kv.delete(recordKey(thread.id));
  });

  // ---------- which machine runs `gh` for a thread ----------

  const hostIds = new Map<string, string>();
  async function hostIdFor(threadId: string): Promise<string | null> {
    const known = hostIds.get(threadId);
    if (known) return known;
    let hostId: string | null = null;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.environmentId) hostId = (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId;
    } catch {
      hostId = null;
    }
    hostId ??= (await bb.sdk.system.config()).primaryHostId;
    if (hostId) hostIds.set(threadId, hostId);
    return hostId;
  }

  // ---------- status reads ----------

  const hostErrors = new Map<string, string>();
  const urlThreads = new Map<string, Set<string>>();
  const inFlight = new Map<string, Promise<void>>();

  /** Read stale (or all, with `force`) URLs: one `gh api graphql` call per machine and GitHub host. */
  async function refreshStatuses(threadId: string, urls: readonly string[], force: boolean): Promise<void> {
    const now = Date.now();
    const wanted = force ? [...new Set(urls)] : cache.stale(urls, now);
    if (wanted.length === 0) return;
    const hostId = await hostIdFor(threadId);
    if (!hostId) {
      hostErrors.set(threadId, "No machine is available to run gh.");
      return;
    }
    const byGithubHost = new Map<string, PullRequestRef[]>();
    for (const url of wanted) {
      const ref = parsePullRequestUrl(url);
      if (!ref) continue;
      byGithubHost.set(ref.host, [...(byGithubHost.get(ref.host) ?? []), ref]);
    }
    const changed = new Set<string>();
    await Promise.all(
      [...byGithubHost].map(async ([hostname, refs]) => {
        const key = `${hostId}|${hostname}|${refs.map((r) => r.url).sort().join(",")}`;
        const running = inFlight.get(key);
        if (running) return running;
        const work = (async () => {
          const blocked = gate.blockedUntil(hostname, Date.now());
          if (blocked !== null) {
            hostErrors.set(threadId, `GitHub rate limit is low; status resumes at ${new Date(blocked).toLocaleTimeString()}.`);
            return;
          }
          const result = await host.call(
            "readPullRequests",
            { hostname, refs: refs.map(({ owner, repo, number, url }) => ({ owner, repo, number, url })) },
            { hostId, signal: disposed.signal },
          );
          if (!result.ok) {
            hostErrors.set(threadId, result.message);
            if (result.rateLimited) gate.backOff(hostname, Date.now() + 15 * 60_000);
            return;
          }
          hostErrors.delete(threadId);
          if (result.rateLimit) gate.record(hostname, result.rateLimit.remaining, result.rateLimit.resetAt);
          const at = Date.now();
          refs.forEach((ref, index) => {
            const lookup = result.lookups[index];
            if (!lookup) return;
            const before = JSON.stringify(cache.get(ref.url)?.lookup ?? null);
            cache.set(ref.url, lookup, at);
            if (JSON.stringify(lookup) !== before) changed.add(ref.url);
          });
        })()
          .catch((error: unknown) => {
            hostErrors.set(threadId, error instanceof Error ? error.message : String(error));
          })
          .finally(() => inFlight.delete(key));
        inFlight.set(key, work);
        return work;
      }),
    );
    const tags = new Set<string>([threadTag(threadId)]);
    for (const url of changed) for (const id of urlThreads.get(url) ?? []) tags.add(threadTag(id));
    bb.rpc.experimental_invalidate([...tags]);
  }

  // ---------- assembling a thread's list ----------

  async function ensureScanned(threadId: string): Promise<ThreadRecord> {
    const record = await loadRecord(threadId);
    if (record.cursor !== null) return record;
    return (await withBudget(scan(threadId), FIRST_READ_BUDGET_MS)) ?? record;
  }

  async function collect(threadId: string): Promise<{ url: string; source: ThreadPr["source"]; addedAt: number; via: string | null }[]> {
    const own = await ensureScanned(threadId);
    const entries = own.prs.map((pr) => ({ ...pr, via: null as string | null }));
    const { includeChildThreads } = await settings.get();
    if (includeChildThreads) {
      try {
        const { threads } = await bb.sdk.threads.experimental_listDescendants({ threadIds: [threadId] });
        const children = (threads[0]?.descendantIds ?? []).slice(0, MAX_CHILD_THREADS);
        const records = await Promise.all(children.map(async (id) => [id, await ensureScanned(id)] as const));
        const seen = new Set(entries.map((e) => e.url));
        for (const [id, record] of records) {
          for (const pr of record.prs) {
            if (seen.has(pr.url) || own.removed.includes(pr.url)) continue;
            seen.add(pr.url);
            entries.push({ ...pr, via: id });
          }
        }
      } catch (error) {
        bb.log.warn(`could not list child threads of ${threadId}: ${String(error)}`);
      }
    }
    for (const entry of entries) {
      const threads = urlThreads.get(entry.url) ?? new Set<string>();
      threads.add(threadId);
      urlThreads.set(entry.url, threads);
    }
    return entries.sort((a, b) => a.addedAt - b.addedAt);
  }

  function present(threadId: string, entries: Awaited<ReturnType<typeof collect>>): ThreadPrs {
    return {
      prs: entries.map((entry): ThreadPr => {
        const ref = parsePullRequestUrl(entry.url);
        const lookup = cache.get(entry.url)?.lookup;
        return {
          url: entry.url,
          name: ref ? shortName(ref) : entry.url,
          source: entry.source,
          viaThreadId: entry.via,
          addedAt: entry.addedAt,
          status: lookup?.outcome === "found" ? lookup.status : null,
          missing: lookup?.outcome === "missing",
        };
      }),
      error: entries.length > 0 ? (hostErrors.get(threadId) ?? null) : null,
    };
  }

  /** The thread's list from cache; reads GitHub first only when nothing is cached yet. */
  async function readThread(threadId: string): Promise<ThreadPrs> {
    const entries = await collect(threadId);
    const urls = entries.map((e) => e.url);
    const uncached = urls.some((url) => cache.get(url) === undefined);
    const refresh = refreshStatuses(threadId, urls, false).catch((error: unknown) =>
      bb.log.warn(`status read for ${threadId} failed: ${String(error)}`),
    );
    if (uncached) await withBudget(refresh, FIRST_READ_BUDGET_MS);
    return present(threadId, entries);
  }

  bb.rpc.register(rpcContract, {
    async threadPullRequests({ keys }) {
      const rows = await Promise.all(keys.map(async (key) => [key, await readThread(key)] as const));
      return Object.fromEntries(rows);
    },
    async refresh({ threadId }) {
      const entries = await collect(threadId);
      await refreshStatuses(
        threadId,
        entries.map((e) => e.url),
        true,
      );
      return { ok: true as const };
    },
    async remove({ threadId, url }) {
      return { removed: await removeFromThread(threadId, url) };
    },
  });

  // Poll open PRs only while someone is looking at the thread.
  bb.rpc.experimental_whileWatched("threadPullRequests", async (read, signal) => {
    if (!("key" in read)) return;
    const threadId = read.key;
    while (!signal.aborted) {
      await sleep(WATCH_INTERVAL_MS, signal);
      if (signal.aborted) return;
      const entries = await collect(threadId).catch(() => []);
      await refreshStatuses(
        threadId,
        entries.map((e) => e.url),
        false,
      ).catch(() => undefined);
    }
  });

  // ---------- writes from people and agents ----------

  async function addToThread(threadId: string, input: string): Promise<{ ref: PullRequestRef; added: boolean }> {
    const ref = parsePullRequestUrl(input);
    if (!ref) {
      throw new PluginCliError(`not a pull request URL: ${input}`, {
        code: "invalid_url",
        hint: "Pass a URL like https://github.com/OWNER/REPO/pull/123.",
      });
    }
    const added = await withThread(threadId, async () => {
      const record = await loadRecord(threadId);
      const next = addPr(record, ref.url, "manual", Date.now());
      await saveRecord(threadId, next);
      return next.prs.length > record.prs.length;
    });
    void invalidateThreadAndAncestors(threadId);
    void refreshStatuses(threadId, [ref.url], false).catch(() => undefined);
    return { ref, added };
  }

  async function removeFromThread(threadId: string, input: string): Promise<boolean> {
    const url = parsePullRequestUrl(input)?.url ?? input;
    const removed = await withThread(threadId, async () => {
      const record = await loadRecord(threadId);
      const next = removePr(record, url);
      await saveRecord(threadId, next);
      return next.prs.length < record.prs.length;
    });
    void invalidateThreadAndAncestors(threadId);
    return removed;
  }

  function requireThread(option: string | undefined, ctxThreadId: string | undefined): string {
    const threadId = option ?? ctxThreadId;
    if (!threadId) {
      throw new PluginCliError("no thread to act on", {
        code: "thread_required",
        hint: "Run this inside a bb thread, or pass --thread <thread-id>.",
      });
    }
    return threadId;
  }

  function formatLine(pr: ThreadPr): string {
    const status = pr.status
      ? `${shortStatus(pr.status).label} · ${pr.status.title}`
      : pr.missing
        ? "not found on GitHub"
        : "status unknown";
    const via = pr.viaThreadId ? `  (child thread ${pr.viaThreadId})` : "";
    return `${pr.name}  ${status}\n  ${pr.url}${via}`;
  }

  const threadOption = {
    thread: { type: "string", description: "Thread id. Defaults to the thread running the command." },
  } as const;

  bb.cli.register(
    defineCli({
      name: "pr-trail",
      summary: "Pull requests this thread opened, with live GitHub status",
      commands: {
        list: cliCommand({
          summary: "List the thread's pull requests and their status",
          options: { ...threadOption, json: { type: "boolean", description: "Print JSON" } },
          async run(input, ctx) {
            const threadId = requireThread(input.options.thread, ctx.threadId);
            const result = await readThread(threadId);
            if (input.options.json) return { exitCode: 0, stdout: `${JSON.stringify(result, null, 2)}\n` };
            if (result.prs.length === 0) return { exitCode: 0, stdout: "No pull requests for this thread yet.\n" };
            const lines = result.prs.map(formatLine);
            if (result.error) lines.push(`\nStatus unavailable: ${result.error}`);
            return { exitCode: 0, stdout: `${lines.join("\n")}\n` };
          },
        }),
        add: cliCommand({
          summary: "Register a pull request with the thread (for PRs made with gh api, MCP or a browser)",
          positionals: [{ name: "url", description: "Pull request URL", required: true }],
          options: threadOption,
          async run(input, ctx) {
            const threadId = requireThread(input.options.thread, ctx.threadId);
            const { ref, added } = await addToThread(threadId, input.positionals.url);
            return { exitCode: 0, stdout: `${added ? "Added" : "Already listed"}: ${shortName(ref)}\n` };
          },
        }),
        remove: cliCommand({
          summary: "Remove a pull request from the thread's list",
          positionals: [{ name: "url", description: "Pull request URL", required: true }],
          options: threadOption,
          async run(input, ctx) {
            const threadId = requireThread(input.options.thread, ctx.threadId);
            const removed = await removeFromThread(threadId, input.positionals.url);
            return { exitCode: 0, stdout: removed ? "Removed.\n" : "It was not listed; it will stay hidden.\n" };
          },
        }),
        refresh: cliCommand({
          summary: "Read status from GitHub now",
          options: threadOption,
          async run(input, ctx) {
            const threadId = requireThread(input.options.thread, ctx.threadId);
            const entries = await collect(threadId);
            await refreshStatuses(
              threadId,
              entries.map((e) => e.url),
              true,
            );
            const result = present(threadId, entries);
            const body = result.prs.map((pr) => `${pr.name}  ${pr.status ? describeStatus(pr.status) : "status unknown"}`);
            if (result.error) body.push(`Status unavailable: ${result.error}`);
            return { exitCode: 0, stdout: `${body.join("\n") || "No pull requests for this thread yet."}\n` };
          },
        }),
      },
    }),
  );

  bb.agents.registerTool({
    name: "pr_trail_add",
    description:
      "Add a GitHub pull request to this thread's PR list. Use it after you open a PR any way other than `gh pr create` (gh api, an MCP tool, a browser), so the user sees it with live status.",
    presentation: { label: { pending: "Adding pull request", completed: "Added pull request" }, icon: { glyph: "GitPullRequest" } },
    parameters: z.object({ url: z.string().describe("Pull request URL, like https://github.com/OWNER/REPO/pull/123") }),
    async execute({ url }, { threadId }) {
      if (!threadId) return { content: [{ type: "text", text: "No thread to add the pull request to." }], isError: true };
      try {
        const { ref, added } = await addToThread(threadId, url);
        return `${added ? "Added" : "Already listed"}: ${shortName(ref)}`;
      } catch (error) {
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
      }
    },
  });
}
