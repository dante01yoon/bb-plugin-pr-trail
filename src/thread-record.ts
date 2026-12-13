import { detectCreatedPullRequests, type CommandItem } from "./detect.js";

export type PrSource = "detected" | "manual";

export interface TrackedPr {
  url: string;
  source: PrSource;
  /** Epoch ms when the PR joined this thread's list. */
  addedAt: number;
}

/** What the plugin keeps per thread, in `bb.storage.kv` under `thread:<id>`. */
export interface ThreadRecord {
  /** The last `item/completed` event sequence scanned; null before the first scan. */
  cursor: number | null;
  prs: TrackedPr[];
  /** URLs a person removed; detection never adds them back. */
  removed: string[];
}

export const EMPTY_RECORD: ThreadRecord = { cursor: null, prs: [], removed: [] };

/** Keeps the record well under the 256 KB kv cap. */
export const MAX_PRS_PER_THREAD = 200;

export interface AddResult {
  record: ThreadRecord;
  /** True when the URL was not on the list before. */
  added: boolean;
}

export function addPr(record: ThreadRecord, url: string, source: PrSource, now: number): AddResult {
  if (source === "detected" && record.removed.includes(url)) return { record, added: false };
  const removed = source === "manual" ? record.removed.filter((u) => u !== url) : record.removed;
  if (record.prs.some((pr) => pr.url === url)) {
    return { record: removed.length === record.removed.length ? record : { ...record, removed }, added: false };
  }
  const prs = [...record.prs, { url, source, addedAt: now }].slice(-MAX_PRS_PER_THREAD);
  return { record: { ...record, prs, removed }, added: true };
}

export function removePr(record: ThreadRecord, url: string): ThreadRecord {
  return {
    ...record,
    prs: record.prs.filter((pr) => pr.url !== url),
    removed: record.removed.includes(url) ? record.removed : [...record.removed, url].slice(-MAX_PRS_PER_THREAD),
  };
}

/** A thread event row as `bb.sdk.threads.events.list` returns it, narrowed to what the scan reads. */
export interface EventRow {
  seq: number;
  type: string;
  data?: unknown;
}

function commandItem(row: EventRow): CommandItem | null {
  if (row.type !== "item/completed") return null;
  const data = row.data as { item?: Partial<CommandItem> & { type?: string } } | undefined;
  const item = data?.item;
  if (item?.type !== "commandExecution" || typeof item.command !== "string") return null;
  return item as CommandItem;
}

export const SCAN_PAGE_SIZE = 100;
/** Pages read per scan call; a longer backlog resumes from the saved cursor next time. */
export const SCAN_MAX_PAGES = 40;

export interface ScanResult {
  record: ThreadRecord;
  /** True when the page budget ran out before the end of the history. */
  more: boolean;
  added: string[];
}

/**
 * Read `item/completed` events after the record's cursor and add every PR a
 * `gh pr create` command created. Never rescans what it has already read.
 */
export async function scanEvents(
  record: ThreadRecord,
  listPage: (afterSeq: number | null) => Promise<readonly EventRow[]>,
  now: number,
): Promise<ScanResult> {
  let next = record;
  const added: string[] = [];
  for (let page = 0; page < SCAN_MAX_PAGES; page += 1) {
    const rows = await listPage(next.cursor);
    for (const row of rows) {
      const item = commandItem(row);
      if (item) {
        for (const ref of detectCreatedPullRequests(item)) {
          const result = addPr(next, ref.url, "detected", now);
          next = result.record;
          if (result.added) added.push(ref.url);
        }
      }
      if (next.cursor === null || row.seq > next.cursor) next = { ...next, cursor: row.seq };
    }
    if (rows.length < SCAN_PAGE_SIZE) {
      // An empty history still counts as scanned.
      if (next.cursor === null) next = { ...next, cursor: 0 };
      return { record: next, more: false, added };
    }
  }
  return { record: next, more: true, added };
}
