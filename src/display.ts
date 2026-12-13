import type { PrStatus } from "./status.js";

/** One short phrase for the row's trailing edge, and how loud it should be. */
export interface ShortStatus {
  label: string;
  tone: "action" | "ready" | "waiting" | "quiet";
}

/** The most useful single thing to say about a pull request. */
export function shortStatus(status: PrStatus): ShortStatus {
  if (status.state === "merged") return { label: "Merged", tone: "quiet" };
  if (status.state === "closed") return { label: "Closed", tone: "quiet" };
  if (status.conflicts) return { label: "Conflicts", tone: "action" };
  if (status.checks.state === "failing") return { label: "Checks failing", tone: "action" };
  if (status.review === "changes_requested") return { label: "Changes requested", tone: "action" };
  if (status.state === "draft") return { label: "Draft", tone: "waiting" };
  if (status.checks.state === "pending") return { label: "Checks running", tone: "waiting" };
  if (status.review === "approved") return { label: "Approved", tone: "ready" };
  if (status.review === "review_required") return { label: "Review required", tone: "waiting" };
  if (status.checks.state === "passing") return { label: "Checks passing", tone: "ready" };
  return { label: "Open", tone: "waiting" };
}

/** A multi-line description for tooltips and CLI output. */
export function describeStatus(status: PrStatus): string {
  const parts: string[] = [status.state[0]!.toUpperCase() + status.state.slice(1)];
  const { checks } = status;
  if (checks.state === "failing") parts.push(`${checks.failed} of ${plural(checks.total, "check")} failing`);
  else if (checks.state === "pending") parts.push(`${checks.pending} of ${plural(checks.total, "check")} running`);
  else if (checks.state === "passing") parts.push(`${plural(checks.total, "check")} passing`);
  if (status.review === "approved") parts.push("approved");
  if (status.review === "changes_requested") parts.push("changes requested");
  if (status.review === "review_required") parts.push("review required");
  if (status.conflicts) parts.push("merge conflicts");
  return parts.join(", ");
}

function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}
