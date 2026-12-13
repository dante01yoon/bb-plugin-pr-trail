import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildQuery, parseResponse } from "../src/graphql.js";
import { shortStatus } from "../src/display.js";

const fixture: unknown = JSON.parse(readFileSync(new URL("./fixture-open-pr.json", import.meta.url), "utf8"));

describe("buildQuery", () => {
  it("aliases each ref in order and asks for the rate limit", () => {
    const query = buildQuery([
      { owner: "a", repo: "b", number: 1 },
      { owner: "c", repo: "d", number: 2 },
    ]);
    expect(query).toContain("rateLimit { remaining resetAt }");
    expect(query).toContain('p0: repository(owner: "a", name: "b")');
    expect(query).toContain("p1: repository(owner: \"c\", name: \"d\")");
    expect(query).toContain("pullRequest(number: 2)");
  });
});

describe("parseResponse", () => {
  it("reads a real GitHub response", () => {
    const { lookups, rateLimit, error } = parseResponse(fixture, [{ url: "https://github.com/cli/cli/pull/15324" }]);
    expect(error).toBeNull();
    expect(rateLimit?.remaining).toBe(4380);
    const lookup = lookups[0];
    expect(lookup?.outcome).toBe("found");
    if (lookup?.outcome !== "found") return;
    expect(lookup.status).toMatchObject({
      state: "open",
      review: "review_required",
      conflicts: false,
      checks: { state: "passing", total: 7, failed: 0, pending: 0 },
    });
    expect(shortStatus(lookup.status)).toEqual({ label: "Review required", tone: "waiting" });
  });

  it("judges each alias on its own when GitHub answers partially", () => {
    const body = {
      data: {
        rateLimit: { remaining: 4000, resetAt: "2026-12-13T16:00:00Z" },
        p0: null,
        p1: { pullRequest: { url: "u1", title: "t", state: "MERGED", isDraft: false, mergeable: "CONFLICTING" } },
        p2: { pullRequest: null },
      },
      errors: [
        { type: "NOT_FOUND", path: ["p0"], message: "Could not resolve to a Repository" },
        { type: "NOT_FOUND", path: ["p2", "pullRequest"], message: "Could not resolve to a PullRequest" },
      ],
    };
    const { lookups, error } = parseResponse(body, [{ url: "u0" }, { url: "u1" }, { url: "u2" }]);
    expect(error).toBeNull();
    expect(lookups[0]).toEqual({ outcome: "missing" });
    expect(lookups[2]).toEqual({ outcome: "missing" });
    expect(lookups[1]?.outcome === "found" && lookups[1].status).toMatchObject({ state: "merged", conflicts: false });
  });

  it("reports a failed request without inventing answers", () => {
    const { lookups, error } = parseResponse({ errors: [{ message: "Bad credentials" }] }, [{ url: "u0" }]);
    expect(lookups).toEqual([null]);
    expect(error).toBe("Bad credentials");
  });

  it("keeps the message of a REST-style failure such as a rate limit", () => {
    const { lookups, error } = parseResponse({ message: "API rate limit exceeded for user" }, [{ url: "u0" }]);
    expect(lookups).toEqual([null]);
    expect(error).toBe("API rate limit exceeded for user");
  });

  it("maps check counts to failing, pending and draft states", () => {
    const pr = (counts: { state: string; count: number }[], rollup: string, extra: object = {}) => ({
      data: {
        p0: {
          pullRequest: {
            state: "OPEN",
            isDraft: false,
            mergeable: "MERGEABLE",
            ...extra,
            commits: {
              nodes: [
                {
                  commit: {
                    statusCheckRollup: {
                      state: rollup,
                      contexts: { totalCount: 3, checkRunCountsByState: counts, statusContextCountsByState: [] },
                    },
                  },
                },
              ],
            },
          },
        },
      },
    });
    const read = (body: unknown) => {
      const lookup = parseResponse(body, [{ url: "u" }]).lookups[0];
      if (lookup?.outcome !== "found") throw new Error("expected a status");
      return lookup.status;
    };
    expect(read(pr([{ state: "FAILURE", count: 1 }, { state: "SUCCESS", count: 2 }], "FAILURE")).checks).toEqual({
      state: "failing",
      total: 3,
      failed: 1,
      pending: 0,
    });
    expect(read(pr([{ state: "IN_PROGRESS", count: 2 }], "PENDING")).checks.state).toBe("pending");
    const draft = read(pr([], "SUCCESS", { isDraft: true, mergeable: "CONFLICTING" }));
    expect(draft.state).toBe("draft");
    expect(shortStatus(draft).label).toBe("Conflicts");
  });
});

describe("shortStatus", () => {
  it("says Draft for a draft whose checks are still running", () => {
    const lookup = parseResponse(
      {
        data: {
          p0: {
            pullRequest: {
              state: "OPEN",
              isDraft: true,
              mergeable: "MERGEABLE",
              commits: { nodes: [{ commit: { statusCheckRollup: { state: "PENDING", contexts: { totalCount: 1 } } } }] },
            },
          },
        },
      },
      [{ url: "u" }],
    ).lookups[0];
    if (lookup?.outcome !== "found") throw new Error("expected a status");
    expect(shortStatus(lookup.status).label).toBe("Draft");
  });
});
