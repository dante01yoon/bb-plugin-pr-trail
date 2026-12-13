import {
  experimental_Icon as Icon,
  experimental_useRpcMutation as useRpcMutation,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import { useCallback } from "react";
import type { ThreadPr } from "../contract";
import { clientContract as rpcContract } from "./client-contract";
import { describeStatus, shortStatus, type ShortStatus } from "../src/display";
import type { PrState } from "../src/status";

const STATE_ICON: Record<PrState, { icon: string; className: string; label: string }> = {
  open: { icon: "GitPullRequestArrow", className: "text-success-foreground", label: "Open" },
  draft: { icon: "GitPullRequestDraft", className: "text-muted-foreground", label: "Draft" },
  merged: { icon: "GitMerge", className: "text-pr-merged", label: "Merged" },
  closed: { icon: "GitPullRequestClosed", className: "text-destructive-text", label: "Closed" },
};

const TONE_CLASS: Record<ShortStatus["tone"], string> = {
  action: "text-destructive-text",
  ready: "text-success-foreground",
  waiting: "text-muted-foreground",
  quiet: "text-muted-foreground",
};

export function PrStateIcon({ pr }: { pr: ThreadPr }) {
  if (!pr.status) {
    return (
      <Icon
        name={pr.missing ? "CircleQuestion" : "GitPullRequest"}
        className="size-3.5 shrink-0 text-muted-foreground"
        aria-label={pr.missing ? "Not found on GitHub" : "Status not read yet"}
      />
    );
  }
  const state = STATE_ICON[pr.status.state];
  return <Icon name={state.icon} className={`size-3.5 shrink-0 ${state.className}`} aria-label={state.label} />;
}

/** `repo` from an `owner/repo#123` name. */
export function repoOf(pr: ThreadPr): string {
  return pr.name.slice(pr.name.indexOf("/") + 1, pr.name.lastIndexOf("#"));
}

/** `#123 Title`, prefixed with the repo when the list spans several repos. */
export function PrLabel({ pr, showRepo }: { pr: ThreadPr; showRepo: boolean }) {
  const number = pr.name.slice(pr.name.lastIndexOf("#"));
  return (
    <span className="flex min-w-0 flex-1 items-center gap-1.5">
      <span className="shrink-0 font-mono tabular-nums">
        {showRepo ? <span className="text-muted-foreground">{repoOf(pr)}</span> : null}
        {number}
      </span>
      {pr.status?.title ? <span className="min-w-0 truncate text-muted-foreground">{pr.status.title}</span> : null}
    </span>
  );
}

/** The repo shared by every PR in the list, or null when they span several. */
export function sharedRepo(prs: readonly ThreadPr[]): string | null {
  const repos = new Set(prs.map(repoOf));
  return repos.size === 1 ? [...repos][0]! : null;
}

export function PrShortStatus({ pr }: { pr: ThreadPr }) {
  if (!pr.status) return pr.missing ? <span className="shrink-0 text-muted-foreground">Not found</span> : null;
  const status = shortStatus(pr.status);
  return <span className={`shrink-0 whitespace-nowrap ${TONE_CLASS[status.tone]}`}>{status.label}</span>;
}

export function prTooltip(pr: ThreadPr): string {
  return [
    pr.status ? `${pr.name} ${pr.status.title}` : pr.name,
    pr.status ? `${pr.status.headRefName} → ${pr.status.baseRefName}` : null,
    pr.status ? describeStatus(pr.status) : pr.missing ? "Not found on GitHub, or this gh account cannot see it" : null,
    pr.viaThreadId ? "Opened by a child thread" : null,
    pr.source === "manual" ? "Added by hand" : null,
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export function useOpenUrl(): (url: string) => void {
  const navigate = useBbNavigate();
  return useCallback(
    (url: string) => {
      if (!navigate.openUrl(url)) window.open(url, "_blank", "noopener,noreferrer");
    },
    [navigate],
  );
}

const ICON_BUTTON =
  "flex size-5 shrink-0 items-center justify-center rounded text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:opacity-50";

export function RemoveButton({ threadId, pr }: { threadId: string; pr: ThreadPr }) {
  const remove = useRpcMutation({ contract: rpcContract, method: "remove" });
  return (
    <button
      type="button"
      className={ICON_BUTTON}
      title="Remove from this list"
      aria-label={`Remove ${pr.name} from this list`}
      disabled={remove.isPending}
      onClick={(event) => {
        event.stopPropagation();
        remove.mutate({ threadId, url: pr.url }).catch(() => undefined);
      }}
    >
      <Icon name="X" className="size-3.5" aria-hidden />
    </button>
  );
}

export function RefreshButton({ threadId }: { threadId: string }) {
  const refresh = useRpcMutation({ contract: rpcContract, method: "refresh" });
  return (
    <button
      type="button"
      className={ICON_BUTTON}
      title="Read status from GitHub now"
      aria-label="Refresh pull request status"
      disabled={refresh.isPending}
      onClick={() => void refresh.mutate({ threadId }).catch(() => undefined)}
    >
      <Icon name="RotateCcw" className={`size-3 ${refresh.isPending ? "animate-spin" : ""}`} aria-hidden />
    </button>
  );
}

/** Counts that deserve a glance: failing checks, conflicts, change requests. */
export function needsAction(prs: readonly ThreadPr[]): number {
  return prs.filter((pr) => pr.status && shortStatus(pr.status).tone === "action").length;
}
