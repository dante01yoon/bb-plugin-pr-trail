// The app's copy of the RPC contract. The server validates every call with
// zod (contract.ts); the browser trusts that and skips bundling zod.
// Type-only SDK imports: marketplace installs build the app without devDependencies,
// and the host provides only `@get-bb/plugin-sdk/app` at runtime.
import type { PluginRpcContract, StandardSchemaV1 } from "@get-bb/plugin-sdk/app";
import type { ThreadPrs } from "../contract";
import { threadTag } from "../src/tags";

function trusted<T>(): StandardSchemaV1<T> {
  return { "~standard": { version: 1, vendor: "pr-trail", validate: (value) => ({ value: value as T }) } };
}

export const clientContract = {
  threadPullRequests: {
    input: trusted<{ keys: string[] }>(),
    output: trusted<Record<string, ThreadPrs>>(),
    keyTags: (key) => [threadTag(key)],
  },
  threadBadges: {
    input: trusted<{ keys: string[] }>(),
    output: trusted<Record<string, ThreadPrs>>(),
    keyTags: (key) => [threadTag(key)],
  },
  refresh: { input: trusted<{ threadId: string }>(), output: trusted<{ ok: true }>() },
  remove: { input: trusted<{ threadId: string; url: string }>(), output: trusted<{ removed: boolean }>() },
} satisfies PluginRpcContract;
