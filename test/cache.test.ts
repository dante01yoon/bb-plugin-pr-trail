import { describe, expect, it } from "vitest";
import { RATE_LIMIT_FLOOR, RateGate, StatusCache, TTL_MS } from "../src/cache.js";
import type { PrLookup, PrState } from "../src/status.js";

function found(state: PrState): PrLookup {
  return {
    outcome: "found",
    status: {
      url: "u",
      title: "t",
      state,
      headRefName: "h",
      baseRefName: "b",
      updatedAt: "",
      checks: { state: "none", total: 0, failed: 0, pending: 0 },
      review: "none",
      conflicts: false,
    },
  };
}

describe("StatusCache", () => {
  it("keeps open PRs fresh for a minute and settled PRs for an hour", () => {
    const cache = new StatusCache();
    cache.set("open", found("open"), 0);
    cache.set("merged", found("merged"), 0);
    cache.set("gone", { outcome: "missing" }, 0);
    expect(cache.stale(["open", "merged", "gone", "never"], TTL_MS.active - 1)).toEqual(["never"]);
    expect(cache.stale(["open", "merged", "gone"], TTL_MS.active)).toEqual(["open"]);
    expect(cache.stale(["open", "merged", "gone"], TTL_MS.missing)).toEqual(["open", "gone"]);
    expect(cache.stale(["merged"], TTL_MS.settled)).toEqual(["merged"]);
  });

  it("deduplicates the URLs it reports", () => {
    expect(new StatusCache().stale(["a", "a", "b"], 0)).toEqual(["a", "b"]);
  });
});

describe("RateGate", () => {
  const reset = "2026-12-13T16:00:00Z";
  const resetMs = Date.parse(reset);

  it("blocks a host below the floor until the window resets", () => {
    const gate = new RateGate();
    gate.record("github.com", RATE_LIMIT_FLOOR - 1, reset);
    expect(gate.blockedUntil("github.com", resetMs - 1)).toBe(resetMs);
    expect(gate.blockedUntil("github.com", resetMs)).toBeNull();
    expect(gate.blockedUntil("ghe.example.com", 0)).toBeNull();
  });

  it("unblocks once the budget is back", () => {
    const gate = new RateGate();
    gate.record("github.com", 0, reset);
    gate.record("github.com", 4000, reset);
    expect(gate.blockedUntil("github.com", 0)).toBeNull();
  });
});
