Agents open pull requests in all sorts of places: the repo they were started in, a scratch worktree in /tmp, a second repository halfway through the task. PR Trail keeps one list per thread of every PR the thread opened, wherever it lives, and keeps each one's status current while you look at it.

## What you get

- An **Opened PRs** section in the thread context card and the Info tab. Each row shows the PR's state, `repo#number`, its title and the one status that matters most right now: checks failing, conflicts, changes requested, checks running, approved, merged.
- A compact summary above the composer in narrow panes, such as "3 PRs · 1 needs attention".
- An optional badge with the PR count on each sidebar row (turn on Organize → Rows → Metadata).
- Click a row to open the PR. Hover it to remove it from the list.

## How PRs get on the list

- **Automatically**, when the thread runs `gh pr create`, the command succeeds, and the PR URL is printed on its own line. The rule is strict on purpose, so URLs that only appear in logs or `gh pr list` output never sneak in.
- **By hand or by agent**, for PRs opened another way (`gh api`, an MCP tool, a browser): `bb pr-trail add <url>`, or the `pr_trail_add` agent tool. A bundled skill tells agents when to use it.
- **From child threads**, listed under the parent. You can turn this off in the plugin's settings.

PR Trail reads only events it has not seen yet, using a saved position per thread, so long threads stay cheap. A PR that GitHub PR Status already shows for the thread's own branch is not listed twice.

## Status

Status comes from one batched `gh api graphql` request per machine, run on the machine the thread runs on. Open PRs refresh every minute while the thread is on screen. Merged and closed PRs refresh hourly. When GitHub's hourly budget runs low, PR Trail pauses reads until it resets and keeps showing the last known status.

## Requirements

- The GitHub CLI (`gh`), signed in with `gh auth login`, on each machine whose threads you want status for. GitHub Enterprise Server works when `gh` is signed in to that host and the host is listed in the GitHub Enterprise hosts setting.
- Nothing else: no token setting, no external service beyond GitHub.
