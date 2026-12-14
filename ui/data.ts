import type { PluginRpcContract, StandardSchemaV1 } from "@get-bb/plugin-sdk/app";
import { experimental_useRpcKeyedQuery as useRpcKeyedQuery } from "@get-bb/plugin-sdk/app";
import { useMemo } from "react";
import type { ThreadPr, ThreadPrs } from "../contract";
import { clientContract as rpcContract } from "./client-contract";

/** The thread's pull requests, minus the one GitHub PR Status already shows for its environment. */
export function useThreadPrs(threadId: string, environmentId: string | null): ThreadPrs | undefined {
  const { data } = useRpcKeyedQuery({ contract: rpcContract, method: "threadPullRequests", keys: [threadId] });
  const shownElsewhere = useEnvironmentPrUrl(environmentId);
  const row = data?.[threadId];
  return useMemo(() => {
    if (!row || !row.dedupeEnvironmentPr || shownElsewhere === null) return row;
    return { ...row, prs: row.prs.filter((pr: ThreadPr) => pr.url !== shownElsewhere) };
  }, [row, shownElsewhere]);
}

// GitHub PR Status (bundled with bb) publishes this keyed read for other
// plugins. Mirroring its shape here, loosely, lets the card skip the PR that
// plugin already draws for the thread's own branch.
const GITHUB_PR_STATUS = "bb--github-pr-status";

type EnvironmentRow = { outcome: string; pullRequest?: { url?: string } };

const keysInput: StandardSchemaV1<{ keys: string[] }> = {
  "~standard": {
    version: 1,
    vendor: "pr-trail",
    validate: (value) => ({ value: value as { keys: string[] } }),
  },
};
const rowsOutput: StandardSchemaV1<Record<string, EnvironmentRow>> = {
  "~standard": {
    version: 1,
    vendor: "pr-trail",
    validate: (value) =>
      typeof value === "object" && value !== null
        ? { value: value as Record<string, EnvironmentRow> }
        : { issues: [{ message: "expected a record" }] },
  },
};
const environmentPrContract = {
  pullRequests: { input: keysInput, output: rowsOutput, keyTags: (key: string) => [`environment:${key}`] },
} satisfies PluginRpcContract;

function useEnvironmentPrUrl(environmentId: string | null): string | null {
  const { data } = useRpcKeyedQuery({
    contract: environmentPrContract,
    pluginId: GITHUB_PR_STATUS,
    method: "pullRequests",
    keys: environmentId ? [environmentId] : [],
    enabled: environmentId !== null,
  });
  const row = environmentId ? data?.[environmentId] : undefined;
  return row?.outcome === "available" ? (row.pullRequest?.url ?? null) : null;
}
