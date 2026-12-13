import type { PullRequestRef } from "./pr-url.js";
import type { ChecksState, PrLookup, PrState, PrStatus, ReviewState } from "./status.js";

/** Pull requests per GraphQL request. Each costs one point of the hourly budget. */
export const GRAPHQL_BATCH_SIZE = 40;

export interface RateLimit {
  remaining: number;
  resetAt: string;
}

const FIELDS = `url title state isDraft headRefName baseRefName updatedAt mergeable reviewDecision
      commits(last: 1) { nodes { commit { statusCheckRollup { state
        contexts(first: 1) { totalCount
          checkRunCountsByState { state count }
          statusContextCountsByState { state count } } } } } }`;

/** One query that reads every ref, aliased `p0`, `p1`, … in input order. */
export function buildQuery(refs: readonly Pick<PullRequestRef, "owner" | "repo" | "number">[]): string {
  const parts = refs.map(
    (ref, index) =>
      `p${index}: repository(owner: ${JSON.stringify(ref.owner)}, name: ${JSON.stringify(ref.repo)}) {
    pullRequest(number: ${ref.number}) { ${FIELDS} } }`,
  );
  return `query PrTrail {\n  rateLimit { remaining resetAt }\n  ${parts.join("\n  ")}\n}`;
}

type Json = Record<string, unknown>;

function obj(value: unknown): Json | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Json) : null;
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function countsBy(value: unknown): Map<string, number> {
  const counts = new Map<string, number>();
  if (!Array.isArray(value)) return counts;
  for (const entry of value) {
    const row = obj(entry);
    if (row && typeof row.state === "string" && typeof row.count === "number") counts.set(row.state, row.count);
  }
  return counts;
}

const FAILED = ["FAILURE", "ERROR", "TIMED_OUT", "CANCELLED", "ACTION_REQUIRED", "STARTUP_FAILURE", "STALE"];
const PENDING = ["PENDING", "QUEUED", "IN_PROGRESS", "WAITING", "REQUESTED", "EXPECTED"];

function sum(counts: Map<string, number>, states: readonly string[]): number {
  return states.reduce((total, state) => total + (counts.get(state) ?? 0), 0);
}

function readChecks(pr: Json): PrStatus["checks"] {
  const nodes = obj(pr.commits)?.nodes;
  const commit = obj(obj(Array.isArray(nodes) ? nodes[0] : null)?.commit);
  const rollup = obj(commit?.statusCheckRollup);
  if (!rollup) return { state: "none", total: 0, failed: 0, pending: 0 };
  const contexts = obj(rollup.contexts);
  const runs = countsBy(contexts?.checkRunCountsByState);
  const statuses = countsBy(contexts?.statusContextCountsByState);
  const failed = sum(runs, FAILED) + sum(statuses, FAILED);
  const pending = sum(runs, PENDING) + sum(statuses, PENDING);
  const total = typeof contexts?.totalCount === "number" ? contexts.totalCount : 0;
  const rollupState = str(rollup.state);
  let state: ChecksState;
  if (rollupState === "FAILURE" || rollupState === "ERROR" || failed > 0) state = "failing";
  else if (rollupState === "PENDING" || rollupState === "EXPECTED" || pending > 0) state = "pending";
  else if (rollupState === "SUCCESS") state = "passing";
  else state = total > 0 ? "passing" : "none";
  return { state, total, failed, pending };
}

function readState(pr: Json): PrState {
  const state = str(pr.state);
  if (state === "MERGED") return "merged";
  if (state === "CLOSED") return "closed";
  return pr.isDraft === true ? "draft" : "open";
}

function readReview(value: unknown): ReviewState {
  if (value === "APPROVED") return "approved";
  if (value === "CHANGES_REQUESTED") return "changes_requested";
  if (value === "REVIEW_REQUIRED") return "review_required";
  return "none";
}

/** Turn one pull request node into a status, or null when it is missing. */
export function readPullRequest(node: unknown, fallbackUrl: string): PrStatus | null {
  const pr = obj(node);
  if (!pr) return null;
  const state = readState(pr);
  return {
    url: str(pr.url, fallbackUrl),
    title: str(pr.title),
    state,
    headRefName: str(pr.headRefName),
    baseRefName: str(pr.baseRefName),
    updatedAt: str(pr.updatedAt),
    checks: readChecks(pr),
    review: readReview(pr.reviewDecision),
    // GitHub keeps reporting CONFLICTING on merged and closed PRs; only an open one can be blocked.
    conflicts: (state === "open" || state === "draft") && pr.mergeable === "CONFLICTING",
  };
}

export interface ParsedResponse {
  /** One entry per ref, in input order, or null when GitHub gave no answer for it. */
  lookups: (PrLookup | null)[];
  rateLimit: RateLimit | null;
  /** The first top-level error message that is not a per-PR NOT_FOUND. */
  error: string | null;
}

/**
 * Read a `gh api graphql` response. GitHub answers partially: a deleted repo
 * or PR nulls its alias and adds a NOT_FOUND error while the others still
 * resolve, so each ref is judged on its own.
 */
export function parseResponse(body: unknown, refs: readonly Pick<PullRequestRef, "url">[]): ParsedResponse {
  const root = obj(body);
  const data = obj(root?.data);
  const errors = Array.isArray(root?.errors) ? root.errors.map(obj).filter((e): e is Json => e !== null) : [];
  const notFound = new Set<string>();
  let error: string | null = null;
  for (const entry of errors) {
    const alias = Array.isArray(entry.path) ? entry.path[0] : undefined;
    if (entry.type === "NOT_FOUND" && typeof alias === "string") notFound.add(alias);
    else error ??= str(entry.message, "GitHub returned an error");
  }
  const rate = obj(data?.rateLimit);
  const rateLimit =
    rate && typeof rate.remaining === "number" ? { remaining: rate.remaining, resetAt: str(rate.resetAt) } : null;
  const lookups = refs.map((ref, index): PrLookup | null => {
    const alias = `p${index}`;
    if (!data) return null;
    const status = readPullRequest(obj(data[alias])?.pullRequest, ref.url);
    if (status) return { outcome: "found", status };
    if (notFound.has(alias) || (alias in data && error === null)) return { outcome: "missing" };
    return null;
  });
  // REST-style failures (bad credentials, a secondary rate limit) carry a top-level message instead of `errors`.
  if (!data && error === null) error = typeof root?.message === "string" ? root.message : "GitHub returned no data";
  return { lookups, rateLimit, error };
}
