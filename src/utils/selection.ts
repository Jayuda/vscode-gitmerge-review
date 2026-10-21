/**
 * Pure helpers for resolving multi-selection in the Merge Requests tree.
 * Kept free of the `vscode` module so they can be unit-tested with node:test.
 */

export interface MrRef {
  provider: string;
  repoFullName: string;
  number: number;
}

/** Stable, globally unique key for a merge request (used for TreeItem ids and de-duping). */
export function mrKey(mr: MrRef): string {
  return `${mr.provider}:${mr.repoFullName}#${mr.number}`;
}

/**
 * Decide which tree elements a context-menu command should act on.
 *
 * - VS Code passes the full multi-selection as the 2nd argument when the user
 *   right-clicks an item that is part of the selection → use it.
 * - Some hosts omit that argument; fall back to the TreeView's own selection
 *   when the clicked item belongs to it.
 * - Right-clicking an item outside the selection acts on that item only.
 * - Invoked without a clicked item (e.g. command palette) → use the TreeView selection.
 */
export function resolveSelection<T>(
  clicked: T | undefined,
  argSelection: readonly T[] | undefined,
  viewSelection: readonly T[],
  keyOf: (item: T) => string
): T[] {
  if (argSelection && argSelection.length > 0) { return [...argSelection]; }
  if (clicked === undefined) { return [...viewSelection]; }
  const clickedKey = keyOf(clicked);
  const inView = viewSelection.some((item) => keyOf(item) === clickedKey);
  return inView ? [...viewSelection] : [clicked];
}

/** Flatten groups of merge requests and drop duplicates (first occurrence wins). */
export function uniqueMergeRequests<M extends MrRef>(groups: readonly (readonly M[])[]): M[] {
  const seen = new Set<string>();
  const result: M[] = [];
  for (const group of groups) {
    for (const mr of group) {
      const key = mrKey(mr);
      if (!seen.has(key)) {
        seen.add(key);
        result.push(mr);
      }
    }
  }
  return result;
}
