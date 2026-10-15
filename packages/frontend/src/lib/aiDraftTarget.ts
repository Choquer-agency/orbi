/** Validate saved AI draft cards as well as freshly generated ones. */
export async function resolveAiDraftTarget(
  proposedThreadId: string | undefined,
  currentThreadId: string | null,
  lookup: (id: string) => Promise<{ data: { id: string } | null }>,
): Promise<string | undefined> {
  // No reply target means the AI intentionally generated a new email.
  if (!proposedThreadId) return undefined;
  for (const id of [...new Set([proposedThreadId, currentThreadId])]) {
    if (!id) continue;
    const result = await lookup(id);
    if (result.data?.id === id) return id;
  }
  return undefined;
}
