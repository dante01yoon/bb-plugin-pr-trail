/** A GitHub pull request, identified by where it lives. */
export interface PullRequestRef {
  /** GitHub hostname, `github.com` or a GitHub Enterprise Server host. */
  host: string;
  owner: string;
  repo: string;
  number: number;
  /** Canonical `https://<host>/<owner>/<repo>/pull/<number>`. */
  url: string;
}

const NAME = /^[A-Za-z0-9_.-]+$/;
const HOST = /^[A-Za-z0-9.-]+(?::\d+)?$/;

/**
 * Parse a pull request URL. Accepts trailing paths such as `/files` and
 * query strings, and returns the canonical form, or null when the input is
 * not a pull request URL.
 */
export function parsePullRequestUrl(input: string): PullRequestRef | null {
  let url: URL;
  try {
    url = new URL(input.trim());
  } catch {
    return null;
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") return null;
  const host = url.host.toLowerCase();
  if (!HOST.test(host)) return null;
  const [owner, repo, kind, rawNumber] = url.pathname.split("/").filter(Boolean);
  if (owner === undefined || repo === undefined || rawNumber === undefined) return null;
  if (kind !== "pull" || !NAME.test(owner) || !NAME.test(repo)) return null;
  if (!/^[1-9]\d{0,9}$/.test(rawNumber)) return null;
  const number = Number(rawNumber);
  return {
    host,
    owner,
    repo,
    number,
    url: `https://${host}/${owner}/${repo}/pull/${number}`,
  };
}

/** `owner/repo#123`, the short label used in lists and CLI output. */
export function shortName(ref: Pick<PullRequestRef, "owner" | "repo" | "number">): string {
  return `${ref.owner}/${ref.repo}#${ref.number}`;
}
