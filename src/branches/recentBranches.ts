/**
 * Per-repository Recent branch LRU for the branch popup: the pure
 * list/map transforms behind the persisted `intellig.recentBranches`
 * map (`{ [repoRootFsPath: string]: string[] }`, most-recent first).
 */

import { sameRepoRoot } from '../utils/normalizeRepoPath';

/** Maximum number of recent branches retained in the LRU. */
export const RECENT_BRANCHES_MAX = 5;

/**
 * Push a branch onto the front of a 5-entry LRU, deduplicating existing entries
 * and evicting from the tail. Pure — returns a new array.
 */
export function updateRecentLru(existing: readonly string[], name: string): string[] {
  const deduped = existing.filter((n) => n !== name);
  const next = [name, ...deduped];
  return next.slice(0, RECENT_BRANCHES_MAX);
}

/**
 * Recent branch names persisted for a repository, tolerating root
 * spelling differences (#95): entries saved before canonical roots are
 * keyed by git's uppercase-drive spelling and must keep matching the
 * canonical root, or the Recent section empties on upgrade. Exact key
 * wins; otherwise the first spelling-equivalent key. Pure — exported
 * for unit tests.
 */
export function recentBranchesForRepo(map: Record<string, string[]>, repoKey: string): string[] {
  if (map[repoKey]) {
    return map[repoKey];
  }
  for (const key of Object.keys(map)) {
    if (sameRepoRoot(key, repoKey)) {
      return map[key];
    }
  }
  return [];
}

/**
 * Record a checkout in the per-repo Recent LRU map, converging
 * spelling-equivalent keys (#95): recents saved under a pre-canonical
 * root spelling carry over, their old key is dropped, and the updated
 * LRU lands under the current root key, so persisted state migrates
 * itself on first use. Pure — returns a new map, exported for tests.
 */
export function withRecordedCheckout(
  map: Record<string, string[]>,
  repoKey: string,
  branchName: string
): Record<string, string[]> {
  const existing = recentBranchesForRepo(map, repoKey);
  const next = Object.create(null) as Record<string, string[]>;
  for (const [key, names] of Object.entries(map)) {
    if (!sameRepoRoot(key, repoKey)) {
      next[key] = names;
    }
  }
  next[repoKey] = updateRecentLru(existing, branchName);
  return next;
}
