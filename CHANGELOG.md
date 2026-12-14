# Changelog

All notable changes to PR Trail. Versions follow [semver](https://semver.org).

## 0.1.1 — 2026-12-14

- Fix marketplace install: the app imported the SDK's root entry at runtime, which is a devDependency and is not available when bb builds an installed plugin's frontend. The app now imports SDK types only, and a test fails if the app bundle imports anything the host does not provide.

## 0.1.0 — 2026-12-13

First release.

- Detect pull requests from successful `gh pr create` commands, reading each thread's events incrementally from a saved cursor.
- `bb pr-trail list | add | remove | refresh` and the `pr_trail_add` agent tool for PRs opened by other means.
- Optional listing of child threads' PRs under the parent (on by default).
- Status from one batched `gh api graphql` query per machine and GitHub host, run on the thread's machine: state, checks, review decision and conflicts.
- Cache of 60 seconds for open PRs and one hour for merged or closed ones, refreshed only while the thread is on screen, with a pause when GitHub's rate limit runs low.
- Opened PRs section in the thread context card and Info tab, a composer banner summary for narrow panes, and a sidebar count badge.
- Reads status from github.com and from GitHub Enterprise hosts you list in the settings, never from other hosts.
- Skips the PR that GitHub PR Status already shows for the thread's environment branch, when that plugin is set to show it.
