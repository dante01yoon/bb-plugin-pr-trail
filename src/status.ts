import { z } from "zod";

export const prStateSchema = z.enum(["open", "draft", "merged", "closed"]);
export type PrState = z.infer<typeof prStateSchema>;

export const checksStateSchema = z.enum(["passing", "failing", "pending", "none"]);
export type ChecksState = z.infer<typeof checksStateSchema>;

export const reviewStateSchema = z.enum(["approved", "changes_requested", "review_required", "none"]);
export type ReviewState = z.infer<typeof reviewStateSchema>;

export const prStatusSchema = z
  .object({
    url: z.string(),
    title: z.string(),
    state: prStateSchema,
    headRefName: z.string(),
    baseRefName: z.string(),
    updatedAt: z.string(),
    checks: z
      .object({
        state: checksStateSchema,
        total: z.number().int().nonnegative(),
        failed: z.number().int().nonnegative(),
        pending: z.number().int().nonnegative(),
      })
      .strict(),
    review: reviewStateSchema,
    conflicts: z.boolean(),
  })
  .strict();
export type PrStatus = z.infer<typeof prStatusSchema>;

/** What a status read found for one pull request. */
export const prLookupSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("found"), status: prStatusSchema }).strict(),
  /** GitHub answered, but the PR does not exist or this account cannot see it. */
  z.object({ outcome: z.literal("missing") }).strict(),
]);
export type PrLookup = z.infer<typeof prLookupSchema>;
