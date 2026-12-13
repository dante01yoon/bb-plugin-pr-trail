---
name: pr-trail
description: Keep a thread's pull request list complete. Use after opening a GitHub pull request by any means other than `gh pr create` (gh api, an MCP tool, a browser, another machine), or when the user asks which PRs this thread opened and how they are doing.
---

# PR Trail

PR Trail lists every GitHub pull request a thread opened, with live status, in
the thread context card, the Info tab and the sidebar.

## What it finds on its own

A PR shows up without any action when the thread ran `gh pr create`, the
command exited 0, and the PR URL was printed alone on its own line. That is
`gh pr create`'s normal output. PRs opened by child threads are listed under
the parent too, unless the user turned that setting off.

## Register other PRs

Detection is deliberately strict. When you open a PR any other way, register
it so the user sees it:

```sh
bb pr-trail add https://github.com/OWNER/REPO/pull/123
```

The `pr_trail_add` tool does the same. Register a PR only when this thread
opened it or the user asked you to track it.

## Other commands

```sh
bb pr-trail list            # PRs and short status; --json for full data
bb pr-trail refresh         # read status from GitHub now
bb pr-trail remove <url>    # hide a PR from this thread's list
```

Every command acts on the current thread. Pass `--thread <id>` to act on
another one.

## Status

Status comes from `gh api graphql` on the machine the thread runs on. If
`list` reports "Status unavailable", `gh` is missing or signed out there; tell
the user to run `gh auth login` on that machine.

## Status on other hosts

Status comes from github.com, plus any GitHub Enterprise Server hosts the user
listed in the plugin's "GitHub Enterprise hosts" setting. A PR on any other
host stays on the list without status, and `list` says the host is not
allowed. Tell the user about the setting; do not work around it.
