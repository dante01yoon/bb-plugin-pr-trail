import type { PrLookup } from "./status.js";

export const TTL_MS = {
  /** Open and draft PRs change often: checks finish, reviews land. */
  active: 60_000,
  /** Merged and closed PRs rarely change again. */
  settled: 60 * 60_000,
  /** A PR GitHub could not find; it may become visible after `gh auth` changes. */
  missing: 10 * 60_000,
} as const;

/** Stop reading while fewer than this many GraphQL points remain this hour. */
export const RATE_LIMIT_FLOOR = 200;

interface Entry {
  lookup: PrLookup;
  fetchedAt: number;
}

export function ttlFor(lookup: PrLookup): number {
  if (lookup.outcome === "missing") return TTL_MS.missing;
  const { state } = lookup.status;
  return state === "merged" || state === "closed" ? TTL_MS.settled : TTL_MS.active;
}

/** Last-known status per PR URL, with a freshness rule per PR state. */
export class StatusCache {
  readonly #entries = new Map<string, Entry>();

  get(url: string): Entry | undefined {
    return this.#entries.get(url);
  }

  set(url: string, lookup: PrLookup, now: number): void {
    this.#entries.set(url, { lookup, fetchedAt: now });
  }

  isFresh(url: string, now: number): boolean {
    const entry = this.#entries.get(url);
    return entry !== undefined && now - entry.fetchedAt < ttlFor(entry.lookup);
  }

  /** URLs from `urls` that need a read now. */
  stale(urls: Iterable<string>, now: number): string[] {
    return [...new Set(urls)].filter((url) => !this.isFresh(url, now));
  }

  delete(url: string): void {
    this.#entries.delete(url);
  }
}

/**
 * GitHub's GraphQL budget per hostname. After a response reports fewer than
 * {@link RATE_LIMIT_FLOOR} points left, reads for that host wait until the
 * window resets, and the UI keeps showing the last-known status.
 */
export class RateGate {
  readonly #blockedUntil = new Map<string, number>();

  record(host: string, remaining: number, resetAt: string): void {
    const reset = Date.parse(resetAt);
    if (remaining < RATE_LIMIT_FLOOR && Number.isFinite(reset)) this.#blockedUntil.set(host, reset);
    else this.#blockedUntil.delete(host);
  }

  /** Block a host for a while after GitHub refused with a rate-limit error. */
  backOff(host: string, until: number): void {
    this.#blockedUntil.set(host, until);
  }

  blockedUntil(host: string, now: number): number | null {
    const until = this.#blockedUntil.get(host);
    if (until === undefined || until <= now) return null;
    return until;
  }
}
