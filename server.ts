import { PluginCliError, cliCommand, defineCli, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { hostContract, rpcContract, threadTag, type ThreadPr, type ThreadPrs } from "./contract.js";
import { RateGate, StatusCache } from "./src/cache.js";
import { describeStatus, shortStatus } from "./src/display.js";
import { GRAPHQL_BATCH_SIZE } from "./src/graphql.js";
import { parsePullRequestUrl, shortName, type PullRequestRef } from "./src/pr-url.js";
import {
  EMPTY_RECORD,
  SCAN_PAGE_SIZE,
  addPr,
  removePr,
  scanEvents,
  type EventRow,
  type PrSource,
  type ThreadRecord,
} from "./src/thread-record.js";

export { rpcContract };

const SCAN_DEBOUNCE_MS = 2_000;
const FIRST_READ_BUDGET_MS = 8_000;
const WATCH_INTERVAL_MS = 60_000;
/** After a failed read, wait this long before asking the same machine and GitHub host again. */
const FAILURE_BACKOFF_MS = 60_000;
const RATE_LIMIT_BACKOFF_MS = 15 * 60_000;
const MAX_CHILD_THREADS = 50;
const GITHUB_PR_STATUS = "bb--github-pr-status";

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done, { once: true });
  });
}

/** `work`'s result, or undefined if it takes longer than `ms`. `work` keeps running either way. */
async function withBudget<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** One PR on a thread's list, with the thread whose record holds it. */
interface Entry {
  url: string;
  source: PrSource;
  addedAt: number;
  /** The child thread that opened it, or null. */
  via: string | null;
  /** The thread whose machine reads its status: `via` or the listed thread. */
  owner: string;
}

export default async function plugin(bb: BbPluginApi) {
  const settings = bb.settings.define({
    includeChildThreads: {
      type: "boolean",
      label: "Include child threads",
      description: "List pull requests opened by a thread's child threads under the parent too.",
      default: true,
    },
    enterpriseHosts: {
      type: "string",
      label: "GitHub Enterprise hosts",
      description:
        "Comma-separated GitHub Enterprise Server hostnames whose PR status PR Trail may read with gh. github.com is always allowed; other hosts are listed without status.",
      default: "",
    },
  });

  const cache = new StatusCache();
  const gate = new RateGate();
  const host = bb.hosts.experimental_client({ contract: hostContract });
  const disposed = new AbortController();
  bb.onDispose(() => disposed.abort());

  async function allowedGithubHosts(): Promise<Set<string>> {
    const { enterpriseHosts } = await settings.get();
    const extra = enterpriseHosts
      .split(",")
      .map((h) => h.trim().toLowerCase())
      .filter((h) => h !== "");
    return new Set(["github.com", ...extra]);
  }

  // ---------- per-thread records ----------

  const recordKey = (threadId: string) => `thread:${threadId}`;
  const loadRecord = async (threadId: string): Promise<ThreadRecord> =>
    (await bb.storage.kv.get<ThreadRecord>(recordKey(threadId))) ?? EMPTY_RECORD;
  const deleted = new Set<string>();
  const saveRecord = async (threadId: string, record: ThreadRecord) => {
    if (!deleted.has(threadId)) await bb.storage.kv.set(recordKey(threadId), record);
  };

  // One writer per thread: scans, CLI writes, removals and deletion queue behind each other.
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
      // Ancestors are a nicety; the thread's own tag keeps its own view correct.
    }
    bb.rpc.experimental_invalidate(tags);
  }

  /** Read new `item/completed` events since the saved cursor. Never a full rescan. */
  function scan(threadId: string): Promise<ThreadRecord> {
    return withThread(threadId, async () => {
      if (deleted.has(threadId)) return EMPTY_RECORD;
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
      if (deleted.has(threadId)) return EMPTY_RECORD;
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
    if (disposed.signal.aborted || deleted.has(threadId) || pendingScans.has(threadId)) return;
    pendingScans.set(
      threadId,
      setTimeout(() => {
        pendingScans.delete(threadId);
        scan(threadId).catch((error: unknown) => bb.log.warn(`scan of ${threadId} failed: ${errorMessage(error)}`));
      }, delay),
    );
  }
  bb.onDispose(() => {
    for (const timer of pendingScans.values()) clearTimeout(timer);
    pendingScans.clear();
  });

  // Events that arrived while the plugin was not loaded are never replayed, so the
  // first read of each thread after a load catches up from its saved cursor.
  const caughtUp = new Set<string>();
  async function ensureScanned(threadId: string): Promise<ThreadRecord> {
    if (deleted.has(threadId)) return EMPTY_RECORD;
    if (caughtUp.has(threadId)) return loadRecord(threadId);
    caughtUp.add(threadId);
    const scanned = scan(threadId).catch((error: unknown) => {
      caughtUp.delete(threadId);
      throw error;
    });
    return (await withBudget(scanned, FIRST_READ_BUDGET_MS)) ?? loadRecord(threadId);
  }

  bb.events.on("experimental_thread.events", ({ thread }) => scheduleScan(thread.id));
  bb.events.on("thread.deleted", ({ thread }) => {
    deleted.add(thread.id);
    const timer = pendingScans.get(thread.id);
    if (timer) clearTimeout(timer);
    pendingScans.delete(thread.id);
    hostIds.delete(thread.id);
    provisionalHostIds.delete(thread.id);
    forgetView(thread.id);
    void withThread(thread.id, () => bb.storage.kv.delete(recordKey(thread.id))).catch(() => undefined);
    if (thread.parentThreadId) void invalidateThreadAndAncestors(thread.parentThreadId);
  });

  // ---------- which machine runs `gh` for a thread ----------

  // Machines of threads with an environment. Threads without one fall back to the
  // primary machine, provisionally: they are asked again in case an environment attaches.
  const hostIds = new Map<string, string>();
  const provisionalHostIds = new Map<string, string>();
  const knownHostId = (threadId: string) => hostIds.get(threadId) ?? provisionalHostIds.get(threadId);
  let primaryHostId: string | null = null;
  async function hostIdFor(threadId: string): Promise<string | null> {
    const known = hostIds.get(threadId);
    if (known) return known;
    try {
      const thread = await bb.sdk.threads.get({ threadId });
      if (thread.environmentId) {
        const { hostId } = await bb.sdk.environments.get({ environmentId: thread.environmentId });
        hostIds.set(threadId, hostId);
        return hostId;
      }
      // A thread without an environment runs on the server's own machine.
      primaryHostId ??= (await bb.sdk.system.config()).primaryHostId;
      if (primaryHostId) provisionalHostIds.set(threadId, primaryHostId);
      return primaryHostId;
    } catch (error) {
      // Not cached: a transient SDK failure must not pin the thread to the wrong machine.
      bb.log.warn(`could not resolve the machine for ${threadId}: ${errorMessage(error)}`);
      return null;
    }
  }

  // ---------- status reads ----------

  /** A machine plus a GitHub host: the scope of one gh login, its cache and its rate limit. */
  const destination = (hostId: string, githubHost: string) => `${hostId}\n${githubHost}`;
  const cacheKey = (hostId: string, url: string) => `${hostId}\n${url}`;

  const destinationErrors = new Map<string, string>();
  const failedUntil = new Map<string, number>();
  const inFlight = new Map<string, Promise<void>>();
  // Host calls run one at a time per machine, so a burst of reads cannot fan out into many gh processes.
  const machineQueues = new Map<string, Promise<unknown>>();
  function onMachine<T>(hostId: string, work: () => Promise<T>): Promise<T> {
    const next = (machineQueues.get(hostId) ?? Promise.resolve()).then(work, work);
    machineQueues.set(
      hostId,
      next.catch(() => undefined),
    );
    return next;
  }

  async function readBatch(hostId: string, githubHost: string, refs: PullRequestRef[]): Promise<void> {
    const dest = destination(hostId, githubHost);
    // The whole read, including recording its outcome, runs inside the machine queue,
    // so the next queued batch sees a rate limit or failure this one hit.
    await onMachine(hostId, async () => {
      if (gate.blockedUntil(dest, Date.now()) !== null || (failedUntil.get(dest) ?? 0) > Date.now()) return;
      const result = await host
        .call(
          "readPullRequests",
          { hostname: githubHost, refs: refs.map(({ owner, repo, number, url }) => ({ owner, repo, number, url })) },
          { hostId, signal: disposed.signal },
        )
        .catch((error: unknown) => ({ ok: false as const, message: errorMessage(error), rateLimited: false }));
      const now = Date.now();
      if (!result.ok) {
        destinationErrors.set(dest, result.message);
        failedUntil.set(dest, now + (result.rateLimited ? RATE_LIMIT_BACKOFF_MS : FAILURE_BACKOFF_MS));
        if (result.rateLimited) gate.backOff(dest, now + RATE_LIMIT_BACKOFF_MS);
        return;
      }
      destinationErrors.delete(dest);
      failedUntil.delete(dest);
      if (result.rateLimit) gate.record(dest, result.rateLimit.remaining, result.rateLimit.resetAt);
      refs.forEach((ref, index) => {
        const lookup = result.lookups[index];
        if (lookup) cache.set(cacheKey(hostId, ref.url), lookup, now);
      });
    });
  }

  /** Read stale (or, with `force`, all) entries: batched per machine and GitHub host, 40 PRs per gh call. */
  async function refreshEntries(entries: readonly Entry[], force: boolean): Promise<void> {
    const allowed = await allowedGithubHosts();
    const owners = [...new Set(entries.map((e) => e.owner))];
    const machines = new Map(await Promise.all(owners.map(async (id) => [id, await hostIdFor(id)] as const)));
    const now = Date.now();
    const batches = new Map<string, { hostId: string; githubHost: string; refs: PullRequestRef[] }>();
    const waits: Promise<void>[] = [];
    // No awaits from here until every staged PR is in `inFlight`, so concurrent refreshes cannot double-read.
    for (const entry of entries) {
      const ref = parsePullRequestUrl(entry.url);
      const hostId = machines.get(entry.owner);
      if (!ref || !hostId) continue;
      const dest = destination(hostId, ref.host);
      if (!allowed.has(ref.host)) {
        destinationErrors.set(dest, `${ref.host} is not an allowed GitHub host. Add it to PR Trail's GitHub Enterprise hosts setting.`);
        continue;
      }
      const key = cacheKey(hostId, ref.url);
      const running = inFlight.get(key);
      if (running) {
        waits.push(running);
        continue;
      }
      if (!force && cache.isFresh(key, now)) continue;
      if (!force && (failedUntil.get(dest) ?? 0) > now) continue;
      const blocked = gate.blockedUntil(dest, now);
      if (blocked !== null) {
        destinationErrors.set(dest, `GitHub's rate limit is low; status resumes at ${new Date(blocked).toLocaleTimeString()}.`);
        continue;
      }
      const batch = batches.get(dest) ?? { hostId, githubHost: ref.host, refs: [] };
      if (!batch.refs.some((r) => r.url === ref.url)) batch.refs.push(ref);
      batches.set(dest, batch);
    }
    for (const { hostId, githubHost, refs } of batches.values()) {
      for (let start = 0; start < refs.length; start += GRAPHQL_BATCH_SIZE) {
        const chunk = refs.slice(start, start + GRAPHQL_BATCH_SIZE);
        const work = readBatch(hostId, githubHost, chunk).finally(() => {
          for (const ref of chunk) inFlight.delete(cacheKey(hostId, ref.url));
        });
        for (const ref of chunk) inFlight.set(cacheKey(hostId, ref.url), work);
        waits.push(work);
      }
    }
    await Promise.all(waits);
  }

  // ---------- assembling a thread's list ----------

  async function collect(threadId: string, { scanFirst }: { scanFirst: boolean }): Promise<Entry[]> {
    const read = scanFirst ? ensureScanned : loadRecord;
    const own = await read(threadId);
    const entries: Entry[] = own.prs.map((pr) => ({ ...pr, via: null, owner: threadId }));
    const { includeChildThreads } = await settings.get();
    if (includeChildThreads) {
      try {
        const { threads } = await bb.sdk.threads.experimental_listDescendants({ threadIds: [threadId] });
        const children = (threads[0]?.descendantIds ?? []).slice(0, MAX_CHILD_THREADS);
        const records = await Promise.all(children.map(async (id) => [id, await read(id)] as const));
        const seen = new Set(entries.map((e) => e.url));
        for (const [id, record] of records) {
          for (const pr of record.prs) {
            if (seen.has(pr.url) || own.removed.includes(pr.url)) continue;
            seen.add(pr.url);
            entries.push({ ...pr, via: id, owner: id });
          }
        }
      } catch (error) {
        bb.log.warn(`could not list child threads of ${threadId}: ${errorMessage(error)}`);
      }
    }
    return entries.sort((a, b) => a.addedAt - b.addedAt);
  }

  let dedupe: { value: boolean; at: number } | null = null;
  async function dedupeEnvironmentPr(): Promise<boolean> {
    if (dedupe && Date.now() - dedupe.at < 60_000) return dedupe.value;
    let value = false;
    try {
      const { values } = await bb.sdk.plugins.getSettings({ pluginId: GITHUB_PR_STATUS });
      value = values.showPullRequest !== false;
    } catch {
      value = false; // Not installed or not readable: show everything.
    }
    dedupe = { value, at: Date.now() };
    return value;
  }

  function present(entries: readonly Entry[], dedupeFlag: boolean): ThreadPrs {
    let error: string | null = null;
    const prs = entries.map((entry): ThreadPr => {
      const ref = parsePullRequestUrl(entry.url);
      const hostId = knownHostId(entry.owner);
      const lookup = hostId ? cache.get(cacheKey(hostId, entry.url))?.lookup : undefined;
      if (ref && hostId) error ??= destinationErrors.get(destination(hostId, ref.host)) ?? null;
      return {
        url: entry.url,
        name: ref ? shortName(ref) : entry.url,
        source: entry.source,
        viaThreadId: entry.via,
        addedAt: entry.addedAt,
        status: lookup?.outcome === "found" ? lookup.status : null,
        missing: lookup?.outcome === "missing",
      };
    });
    return { prs, error, dedupeEnvironmentPr: dedupeFlag };
  }

  // What each thread's readers last received, so background reads invalidate
  // only when something they would see has changed.
  const views = new Map<string, { entries: Entry[]; json: string }>();
  const urlThreads = new Map<string, Set<string>>();
  function remember(threadId: string, entries: Entry[], view: ThreadPrs): void {
    forgetView(threadId);
    views.set(threadId, { entries, json: JSON.stringify(view) });
    for (const entry of entries) {
      const threads = urlThreads.get(entry.url) ?? new Set<string>();
      threads.add(threadId);
      urlThreads.set(entry.url, threads);
    }
  }
  function forgetView(threadId: string): void {
    for (const entry of views.get(threadId)?.entries ?? []) {
      const threads = urlThreads.get(entry.url);
      threads?.delete(threadId);
      if (threads?.size === 0) urlThreads.delete(entry.url);
    }
    views.delete(threadId);
  }

  async function notifyChanged(entries: readonly Entry[]): Promise<void> {
    const touched = new Set<string>();
    for (const entry of entries) for (const id of urlThreads.get(entry.url) ?? []) touched.add(id);
    const flag = await dedupeEnvironmentPr();
    const tags: string[] = [];
    for (const id of touched) {
      const view = views.get(id);
      if (!view) continue;
      const next = JSON.stringify(present(view.entries, flag));
      if (next !== view.json) {
        views.set(id, { ...view, json: next });
        tags.push(threadTag(id));
      }
    }
    if (tags.length > 0) bb.rpc.experimental_invalidate(tags);
  }

  function refreshInBackground(entries: Entry[], force: boolean): Promise<void> {
    return refreshEntries(entries, force)
      .then(() => notifyChanged(entries))
      .catch((error: unknown) => bb.log.warn(`status read failed: ${errorMessage(error)}`));
  }

  /** The thread's list from cache; reads GitHub first only when a PR has no cached status yet. */
  async function readThread(threadId: string): Promise<ThreadPrs> {
    const entries = await collect(threadId, { scanFirst: true });
    const uncached = entries.some((entry) => {
      const hostId = knownHostId(entry.owner);
      return !hostId || cache.get(cacheKey(hostId, entry.url)) === undefined;
    });
    const refresh = refreshInBackground(entries, false);
    if (uncached) await withBudget(refresh, FIRST_READ_BUDGET_MS);
    const view = present(entries, await dedupeEnvironmentPr());
    if (!deleted.has(threadId)) remember(threadId, entries, view);
    return view;
  }

  /** Stored lists and cached status only: cheap enough for every sidebar row. */
  async function readBadge(threadId: string): Promise<ThreadPrs> {
    const entries = await collect(threadId, { scanFirst: false });
    for (const entry of entries) if (!knownHostId(entry.owner)) void hostIdFor(entry.owner);
    return present(entries, await dedupeEnvironmentPr());
  }

  async function perKey(keys: readonly string[], read: (key: string) => Promise<ThreadPrs>) {
    const rows = await Promise.all(
      keys.map(async (key) => {
        try {
          return [key, await read(key)] as const;
        } catch (error) {
          return [key, { prs: [], error: errorMessage(error), dedupeEnvironmentPr: false }] as const;
        }
      }),
    );
    return Object.fromEntries(rows);
  }

  bb.rpc.register(rpcContract, {
    threadPullRequests: ({ keys }) => perKey(keys, readThread),
    threadBadges: ({ keys }) => perKey(keys, readBadge),
    async refresh({ threadId }) {
      const entries = await collect(threadId, { scanFirst: true });
      await refreshEntries(entries, true);
      await notifyChanged(entries);
      bb.rpc.experimental_invalidate([threadTag(threadId)]);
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
      const entries = await collect(threadId, { scanFirst: false }).catch(() => []);
      await refreshInBackground(entries, false);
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
      const result = addPr(await loadRecord(threadId), ref.url, "manual", Date.now());
      await saveRecord(threadId, result.record);
      return result.added;
    });
    void invalidateThreadAndAncestors(threadId);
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
            const entries = await collect(threadId, { scanFirst: true });
            await refreshEntries(entries, true);
            await notifyChanged(entries);
            const result = present(entries, false);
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
        return { content: [{ type: "text", text: errorMessage(error) }], isError: true };
      }
    },
  });
}
