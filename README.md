<p align="center"><img src="assets/icon.png" width="72" height="72" alt="PR Trail icon"></p>

# PR Trail

[![CI](https://github.com/dante01yoon/bb-plugin-pr-trail/actions/workflows/ci.yml/badge.svg)](https://github.com/dante01yoon/bb-plugin-pr-trail/actions/workflows/ci.yml)

A [bb](https://getbb.app) plugin that lists every GitHub pull request a thread opened, with live status, beside the conversation.

Agents open PRs in the repo they started in, in scratch worktrees, in a second repository halfway through a task. bb's built-in GitHub PR Status covers the branch checked out in the thread's environment. PR Trail covers the rest: one list per thread, wherever the PRs live.

![Opened PRs in the thread context card, dark theme](screenshots/context-card-dark.png)

## Install

In bb, open the plugin store and search for **PR Trail**, or run:

```sh
bb plugin install pr-trail
```

You need the GitHub CLI signed in (`gh auth login`) on each machine whose threads you want status for.

PR Trail reads status from github.com only, unless you add GitHub Enterprise Server hostnames to the **GitHub Enterprise hosts** setting. That keeps a PR link pointing at some other host from receiving your `gh` credentials.

## What it shows

| Surface | What you see |
| --- | --- |
| Thread context card | An **Opened PRs** section: state icon, `repo#number`, title, and the status that matters most right now. Long lists fold after five rows. |
| Info tab | The same list. |
| Composer banner (narrow panes) | A one-line summary such as `3 PRs · 1 needs attention`, which expands to the list. |
| Sidebar rows | A PR count badge, red when a PR needs attention. Turn on Organize → Rows → Metadata to see it. |

The short status picks one of: Merged, Closed, Conflicts, Checks failing, Changes requested, Checks running, Draft, Approved, Review required, Checks passing, Open. Hover a row for the branch, check counts and review state.

![The same list in the light theme](screenshots/context-card-light.png)

## How PRs get on the list

**Detected.** A PR is added when the thread ran `gh pr create`, the command exited 0, and the URL was printed alone on its own line, which is what `gh pr create` does. URLs that appear in logs, `echo` output or `gh pr list` tables are ignored.

**Registered.** For PRs opened any other way:

```sh
bb pr-trail add https://github.com/OWNER/REPO/pull/123   # register
bb pr-trail remove https://github.com/OWNER/REPO/pull/123  # hide; detection will not re-add it
bb pr-trail list [--json]                                  # list with status
bb pr-trail refresh                                        # read GitHub now
```

Agents get a `pr_trail_add` tool and a skill that tells them when to call it. Every command acts on the current thread; pass `--thread <id>` for another.

**Child threads.** PRs a child thread opened are listed under the parent too. Turn this off with `bb plugin config pr-trail set includeChildThreads false`.

## How it works

- **Incremental scan.** The plugin keeps a cursor per thread and reads only `item/completed` events after it, when bb reports new events for that thread. It never rescans a thread's history.
- **Status where the thread runs.** A host entry runs `gh api graphql` on the thread's machine, so a remote machine uses its own `gh` login. All of a thread's PRs on one GitHub host go in one aliased query (40 PRs per request).
- **Cache.** Open and draft PRs are re-read after 60 seconds, merged and closed ones after an hour, and only while someone is looking at the thread. When fewer than 200 GraphQL points remain in GitHub's hourly window, reads for that host pause until it resets, and the last known status stays on screen.
- **No duplicates with GitHub PR Status.** The card skips the PR that GitHub PR Status already shows for the thread's environment branch.

## Compared with similar plugins

- **GitHub PR Status** (built into bb) shows the PR for the branch checked out in each of the thread's environments. PR Trail adds the PRs outside those environments and hides the one GitHub PR Status already shows.
- **thread-prs** works from environment branches and PRs linked through Focus Board. PR Trail works from what the thread actually ran, plus explicit registration.
- **session-mrs** also reads `gh pr create` from the event log and covers GitLab too. PR Trail scans incrementally instead of rereading history on every idle, runs `gh` on the thread's machine rather than the server's, uses a stricter detection rule, and lets agents register PRs made by other means.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
