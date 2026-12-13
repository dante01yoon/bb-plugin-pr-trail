# Contributing to PR Trail

Bug reports, fixes and small features are welcome. For anything larger than a
bug fix, open an issue first so we can agree on the shape before you write it.

## Set up

You need Node.js 22 or newer, npm, the `gh` CLI, and a bb install (for the
`bb` command).

```sh
git clone https://github.com/dante01yoon/bb-plugin-pr-trail.git
cd bb-plugin-pr-trail
npm install
```

## Layout

| Path | What it holds |
| --- | --- |
| `server.ts` | The plugin's server entry: event scanning, status reads, RPC, the `bb pr-trail` command and the agent tool. |
| `host.ts` | The host entry. Runs `gh api graphql` on the thread's machine. |
| `app.tsx`, `ui/` | The frontend: context card section, Info tab section, banner and sidebar badge. |
| `contract.ts` | Zod schemas for the RPC and host contracts. `ui/client-contract.ts` is the browser's zod-free copy; keep the two in step. |
| `src/` | Pure logic with no bb dependency: URL parsing, `gh pr create` detection, the GraphQL query and parser, the status cache, the per-thread record and scanner. |
| `test/` | Vitest tests. `fixture-open-pr.json` is a real GitHub response. |
| `skills/pr-trail/` | The skill bb gives agents. Update it when commands change. |

## Check your change

```sh
npm run typecheck
npm test
npm run build      # bb plugin build
```

CI runs the first two on every push and pull request.

Write a test for every change to `src/`. For a bug fix, add the test first,
watch it fail, then fix the code. Server behavior tests use the SDK's fake
plugin host (`@get-bb/plugin-sdk/testing`); see `test/server.test.ts`.

## Try it in bb

Do not develop against the bb you use every day. Start a separate bb with its
own data directory and ports, then install the plugin there from your
checkout:

```sh
BB_APP=/Applications/bb.app/Contents/Resources/app.asar.unpacked/node_modules/bb-app
DATA=$(mktemp -d)
node "$BB_APP/dist/bb-app.js" --data-dir "$DATA" --server-port 47100 --host-daemon-port 47101 --bundled
# in another terminal
export BB_DATA_DIR="$DATA" BB_SERVER_URL=http://127.0.0.1:47100 BB_HOST_DAEMON_PORT=47101
bb plugin install . --yes
bb plugin dev          # rebuilds and reloads on save
```

Open http://127.0.0.1:47100 in a browser. Stop the server and delete `$DATA`
when you are done. `bb plugin logs pr-trail -f` shows the plugin's log.

## Pull requests

- Keep each pull request to one change.
- Describe what changed and how you checked it. Screenshots help for UI changes; capture both the light and dark theme.
- Use the SDK's host components (`experimental_InfoSection`, `experimental_ThreadContextCardRow` and friends) and theme tokens such as `text-muted-foreground`. Do not hard-code colors.
- The plugin uses `experimental_` SDK APIs. If bb renames one, update the call and bump `engines.bbPluginSdk`.

## Release

Maintainers release from `main`.

1. Update `version` in `package.json` and add a section to `CHANGELOG.md`.
2. Run `npm run typecheck && npm test && npm run build`.
3. Run `bb plugin publish --check` and fix every error.
4. Commit, then tag and push:

   ```sh
   git tag -a vX.Y.Z -m "Release vX.Y.Z"
   git push origin main vX.Y.Z
   ```

5. Within about 30 minutes the marketplace crawler reads the tag. Check the result:

   ```sh
   curl -s https://getbb.app/marketplace/index/v1/report.json | jq '.sources["github:dante01yoon/bb-plugin-pr-trail"]'
   ```

Never move a published tag. Fix a bad release with a new version.
