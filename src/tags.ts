/** The RPC invalidation tag for one thread's pull request list. */
export function threadTag(threadId: string): string {
  return `thread:${threadId}`;
}
