import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { prLookupSchema, prStatusSchema } from "./src/status.js";

export const MAX_THREAD_KEYS = 200;

export { threadTag } from "./src/tags.js";
import { threadTag } from "./src/tags.js";

export const threadPrSchema = z
  .object({
    url: z.string(),
    /** `owner/repo#123`. */
    name: z.string(),
    source: z.enum(["detected", "manual"]),
    /** The child thread that opened it; null when this thread did. */
    viaThreadId: z.string().nullable(),
    addedAt: z.number(),
    /** Last-known status; null until the first read succeeds. */
    status: prStatusSchema.nullable(),
    /** True when GitHub answered that the PR does not exist or is not visible. */
    missing: z.boolean(),
  })
  .strict();
export type ThreadPr = z.infer<typeof threadPrSchema>;

export const threadPrsSchema = z
  .object({
    prs: z.array(threadPrSchema),
    /** Why status could not be read, such as `gh` missing or signed out. */
    error: z.string().nullable(),
    /**
     * True when GitHub PR Status draws the thread environment's own PR, so the
     * app can skip that one; false when its "Show pull request" setting is off.
     */
    dedupeEnvironmentPr: z.boolean(),
  })
  .strict();
export type ThreadPrs = z.infer<typeof threadPrsSchema>;

export const rpcContract = defineRpcContract({
  threadPullRequests: {
    experimental_description: "Pull requests each thread opened or registered, with last-known GitHub status, keyed by thread id.",
    input: z.object({ keys: z.array(z.string().min(1)).min(1).max(MAX_THREAD_KEYS) }).strict(),
    output: z.record(z.string(), threadPrsSchema),
    keyTags: (key) => [threadTag(key)],
  },
  threadBadges: {
    experimental_description:
      "The same lists from stored data and cached status only, for sidebar badges. Never reads GitHub or scans history.",
    input: z.object({ keys: z.array(z.string().min(1)).min(1).max(MAX_THREAD_KEYS) }).strict(),
    output: z.record(z.string(), threadPrsSchema),
    keyTags: (key) => [threadTag(key)],
  },
  refresh: {
    experimental_description: "Read the thread's pull requests from GitHub now, ignoring cached status.",
    input: z.object({ threadId: z.string().min(1) }).strict(),
    output: z.object({ ok: z.literal(true) }).strict(),
  },
  remove: {
    experimental_description: "Remove a pull request from a thread's list.",
    input: z.object({ threadId: z.string().min(1), url: z.string().min(1) }).strict(),
    output: z.object({ removed: z.boolean() }).strict(),
  },
});

import { GRAPHQL_BATCH_SIZE } from "./src/graphql.js";

const hostRefSchema = z
  .object({
    owner: z.string().min(1),
    repo: z.string().min(1),
    number: z.number().int().positive(),
    url: z.string().min(1),
  })
  .strict();

export const hostContract = defineRpcContract({
  readPullRequests: {
    experimental_retryable: true,
    input: z
      .object({
        /** GitHub hostname passed to `gh api --hostname`. */
        hostname: z.string().min(1),
        refs: z.array(hostRefSchema).min(1).max(GRAPHQL_BATCH_SIZE),
      })
      .strict(),
    output: z.discriminatedUnion("ok", [
      z
        .object({
          ok: z.literal(true),
          /** One per input ref, in order; null when GitHub gave no answer for it. */
          lookups: z.array(prLookupSchema.nullable()),
          rateLimit: z.object({ remaining: z.number(), resetAt: z.string() }).strict().nullable(),
          /** A non-fatal error GitHub reported beside the data. */
          warning: z.string().nullable(),
        })
        .strict(),
      z
        .object({
          ok: z.literal(false),
          message: z.string().min(1),
          /** True when GitHub refused because the rate limit ran out. */
          rateLimited: z.boolean(),
        })
        .strict(),
    ]),
  },
});
