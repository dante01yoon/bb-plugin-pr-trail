import {
  definePluginApp,
  experimental_Icon as Icon,
  experimental_InfoList as InfoList,
  experimental_InfoListRow as InfoListRow,
  experimental_InfoSection as InfoSection,
  experimental_THREAD_INFO_SECTION_GROUPS as SECTION_GROUPS,
  experimental_ThreadContextCardRow as ThreadContextCardRow,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  type ExperimentalThreadContextCardProps,
  type ExperimentalThreadContextSegmentInput,
  type ExperimentalThreadContextSegmentProps,
  type ExperimentalThreadInfoProps,
  type ExperimentalThreadRowMetadataDataInput,
  type ExperimentalThreadRowMetadataProps,
} from "@get-bb/plugin-sdk/app";
import type { ThreadPr, ThreadPrs } from "./contract";
import { clientContract as rpcContract } from "./ui/client-contract";
import { useThreadPrs } from "./ui/data";
import {
  PrLabel,
  PrShortStatus,
  PrStateIcon,
  RefreshButton,
  RemoveButton,
  needsAction,
  prTooltip,
  sharedRepo,
  useOpenUrl,
} from "./ui/parts";

const SECTION_LABEL = "Opened PRs";
const LIST_LIMIT = 5;

function StatusError({ message }: { message: string }) {
  return (
    <p className="flex items-start gap-1.5 px-1 py-1 text-xs text-muted-foreground" title={message}>
      <Icon name="AlertTriangle" className="mt-0.5 size-3 shrink-0 text-attention" aria-hidden />
      <span className="line-clamp-2">Status unavailable: {message}</span>
    </p>
  );
}

function RepoAccessory({ repo }: { repo: string | null }) {
  return repo === null ? null : <span className="min-w-0 truncate text-xs text-muted-foreground">{repo}</span>;
}

function CardSection({ threadId, environment }: ExperimentalThreadContextCardProps) {
  const data = useThreadPrs(threadId, environment?.id ?? null);
  const open = useOpenUrl();
  if (!data || data.prs.length === 0) return null;
  const repo = sharedRepo(data.prs);
  return (
    <InfoSection
      label={SECTION_LABEL}
      count={data.prs.length}
      accessory={<RepoAccessory repo={repo} />}
      trailing={<RefreshButton threadId={threadId} />}
    >
      <InfoList
        items={data.prs}
        getKey={(pr) => pr.url}
        limit={LIST_LIMIT}
        renderItem={(pr) => (
          <li className="list-none">
            <ThreadContextCardRow
              leading={<PrStateIcon pr={pr} />}
              label={<PrLabel pr={pr} showRepo={repo === null} />}
              title={prTooltip(pr)}
              trailing={<PrShortStatus pr={pr} />}
              action={<RemoveButton threadId={threadId} pr={pr} />}
              onClick={() => open(pr.url)}
            />
          </li>
        )}
      />
      {data.error ? <StatusError message={data.error} /> : null}
    </InfoSection>
  );
}

function InfoTabSection({ threadId, environment }: ExperimentalThreadInfoProps) {
  const data = useThreadPrs(threadId, environment?.id ?? null);
  const open = useOpenUrl();
  if (!data || data.prs.length === 0) return null;
  const repo = sharedRepo(data.prs);
  return (
    <InfoSection
      label={SECTION_LABEL}
      count={data.prs.length}
      accessory={<RepoAccessory repo={repo} />}
      trailing={<RefreshButton threadId={threadId} />}
    >
      <InfoList
        items={data.prs}
        getKey={(pr) => pr.url}
        limit={LIST_LIMIT}
        renderItem={(pr) => (
          <InfoListRow
            leading={<PrStateIcon pr={pr} />}
            name={<PrLabel pr={pr} showRepo={repo === null} />}
            title={prTooltip(pr)}
            trailing={<PrShortStatus pr={pr} />}
            onSelect={() => open(pr.url)}
          />
        )}
      />
      {data.error ? <StatusError message={data.error} /> : null}
    </InfoSection>
  );
}

// ---------- banner: narrow panes and threads shown in a panel ----------

function summarize(prs: readonly ThreadPr[]): string {
  const action = needsAction(prs);
  const open = prs.filter((pr) => pr.status?.state === "open" || pr.status?.state === "draft").length;
  const merged = prs.filter((pr) => pr.status?.state === "merged").length;
  const parts = [`${prs.length} PR${prs.length === 1 ? "" : "s"}`];
  if (action > 0) parts.push(`${action} need${action === 1 ? "s" : ""} attention`);
  else if (open > 0) parts.push(`${open} open`);
  if (merged > 0) parts.push(`${merged} merged`);
  return parts.join(" · ");
}

function useBannerVisible({ threadId, environment }: ExperimentalThreadContextSegmentInput): boolean {
  return (useThreadPrs(threadId, environment?.id ?? null)?.prs.length ?? 0) > 0;
}

function BannerSummary({ threadId, environment, isExpanded, onToggle, toggleRef }: ExperimentalThreadContextSegmentProps) {
  const data = useThreadPrs(threadId, environment?.id ?? null);
  if (!data || data.prs.length === 0) return null;
  const action = needsAction(data.prs) > 0;
  return (
    <button
      ref={toggleRef}
      type="button"
      aria-expanded={isExpanded}
      onClick={onToggle}
      className="flex min-w-0 items-center gap-1.5 rounded px-1 text-xs text-muted-foreground transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
    >
      <Icon
        name="GitPullRequest"
        className={`size-3.5 shrink-0 ${action ? "text-destructive-text" : ""}`}
        aria-hidden
      />
      <span className="truncate">{summarize(data.prs)}</span>
    </button>
  );
}

function BannerDetails({ threadId, environment, isExpanded, onToggle, collapseRef }: ExperimentalThreadContextSegmentProps) {
  const data = useThreadPrs(threadId, environment?.id ?? null);
  const open = useOpenUrl();
  if (!isExpanded || !data) return null;
  const showRepo = sharedRepo(data.prs) === null;
  return (
    <div className="flex flex-col gap-0.5 px-1 pb-1 text-xs">
      <ul className="flex flex-col">
        {data.prs.map((pr) => (
          <li key={pr.url} className="list-none">
            <button
              type="button"
              title={prTooltip(pr)}
              onClick={() => open(pr.url)}
              className="flex w-full min-w-0 items-center gap-2 rounded px-1 py-1 text-left text-foreground transition-colors hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            >
              <PrStateIcon pr={pr} />
              <PrLabel pr={pr} showRepo={showRepo} />
              <PrShortStatus pr={pr} />
            </button>
          </li>
        ))}
      </ul>
      {data.error ? <StatusError message={data.error} /> : null}
      <button
        ref={collapseRef}
        type="button"
        onClick={onToggle}
        className="self-start rounded px-1 text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        Hide pull requests
      </button>
    </div>
  );
}

// ---------- sidebar badge ----------

type RowData = Record<string, ThreadPrs> | undefined;

function useRowData({ threads }: ExperimentalThreadRowMetadataDataInput): RowData {
  const keys = threads.map((thread) => thread.id);
  return useRpcKeyedQuery({
    contract: rpcContract,
    method: "threadBadges",
    keys,
    enabled: keys.length > 0,
  }).data;
}

function RowBadge({ thread, data }: ExperimentalThreadRowMetadataProps<RowData>) {
  const prs = data?.[thread.id]?.prs;
  if (!prs || prs.length === 0) return null;
  const action = needsAction(prs);
  return (
    <span
      className={`inline-flex items-center gap-0.5 text-2xs tabular-nums ${action > 0 ? "text-destructive-text" : "text-muted-foreground"}`}
      title={summarize(prs)}
    >
      <Icon name="GitPullRequest" className="size-3" aria-hidden />
      {prs.length}
    </span>
  );
}

export default definePluginApp((app) => {
  app.slots.experimental_threadContextItem({
    id: "opened-prs",
    title: SECTION_LABEL,
    group: SECTION_GROUPS.related,
    order: 30,
    banner: { summary: BannerSummary, details: BannerDetails, useVisible: useBannerVisible },
    card: { section: CardSection },
  });
  app.slots.experimental_threadInfoSection({
    id: "opened-prs",
    group: SECTION_GROUPS.related,
    order: 40,
    component: InfoTabSection,
  });
  app.slots.experimental_threadRowMetadata<RowData>({
    id: "opened-prs",
    order: 20,
    useData: useRowData,
    component: RowBadge,
  });
});
