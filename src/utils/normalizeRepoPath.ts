/**
 * Canonical repository-path identity (spec L14).
 *
 * Repository identity comparisons (e.g. "is the dropdown's selected
 * repo still in the rebuilt list?") must not compare `Uri.fsPath`
 * strings directly. On Windows the same repo can surface with a
 * lower- or upper-case drive letter (`C:\repo` vs `c:\repo`) and with
 * either slash flavor (`C:\repo` vs `C:/repo`), depending on whether
 * the path came from VS Code, from `git rev-parse --show-toplevel`,
 * or from a workspace-folder URI. Comparing the raw strings then
 * reports two spellings of the same directory as different repos —
 * which is exactly the class of bug that made the repo selector jump
 * to the wrong repo after a reload.
 *
 * `normalizeRepoPath` collapses those spellings to a single canonical
 * form so identity comparisons are stable across the platforms and
 * path sources the extension sees.
 *
 * Normalization rules:
 *   - Replace every backslash with a forward slash.
 *   - Lowercase a leading Windows drive letter (`C:/...` -> `c:/...`).
 *     Drive letters are case-insensitive on Windows; the rest of the
 *     path is left as-is.
 *   - Strip a single trailing slash (except for a bare root `/`).
 *   - POSIX paths keep their case — Linux/macOS-with-case-sensitive-FS
 *     treat `/Repo` and `/repo` as distinct directories, so lowercasing
 *     the whole path would wrongly merge them.
 */
import * as path from 'path';
import type * as vscode from 'vscode';

/** Normalize a repository root path string to its canonical identity form. */
export function normalizeRepoPathString(fsPath: string): string {
  if (!fsPath) {
    return '';
  }

  // Unify slash flavor first so the drive-letter and trailing-slash
  // checks below only need to reason about forward slashes.
  let out = fsPath.replace(/\\/g, '/');

  // Lowercase a leading Windows drive letter: "C:/..." -> "c:/...".
  // Only the drive letter is case-folded; the remainder is untouched.
  if (/^[A-Za-z]:/.test(out)) {
    out = out[0].toLowerCase() + out.slice(1);
  }

  // Strip a single trailing slash, but never reduce a bare root to ''.
  if (out.length > 1 && out.endsWith('/')) {
    out = out.slice(0, -1);
  }

  return out;
}

/** Normalize a repository root `Uri` to its canonical identity form. */
export function normalizeRepoPath(uri: vscode.Uri): string {
  return normalizeRepoPathString(uri.fsPath);
}

/**
 * True when `p` is spelled as a Windows absolute path (drive-letter,
 * UNC, or extended-length form), regardless of the host OS. Lets path
 * math pick `path.win32` semantics for Windows spellings even when the
 * code (or a unit test) runs on POSIX.
 */
export function isWindowsPathSpelling(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || /^[\\/]{2}[^\\/]/.test(p);
}

/**
 * Canonical FS spelling of a repository root (#95) — the form
 * GitService keys its registry/watchers/caches by and stores in
 * `rootUri`, so every source spelling of the same repo agrees.
 *
 * Unlike {@link normalizeRepoPathString} (a comparison key with
 * forward slashes), the result is a valid filesystem path in the
 * spelling VS Code itself produces: lowercase drive letter,
 * backslash separators, no trailing separator (except a drive root).
 * Collapses drive-letter case, slash flavor, redundant/mixed
 * separators, dot segments, UNC server/share case, and
 * extended-length (`\\?\`) prefixes. Path-body case is preserved
 * (L14: only the drive letter folds — git and VS Code both preserve
 * body case, so sources never disagree there). POSIX paths only lose
 * trailing slashes; case and backslashes are significant there.
 * Drive-relative paths (`C:repo`) pass through untouched: they are
 * not the drive-absolute root.
 */
export function canonicalRepoRootPath(rootPath: string): string {
  if (!rootPath) {
    return rootPath;
  }
  let p = rootPath;

  // Extended-length prefix: `\\?\C:\repo` / `\\?\UNC\Server\Share\repo`
  // name the same directories as their plain spellings.
  const extended = /^[\\/]{2}\?[\\/](.*)$/.exec(p);
  if (extended) {
    const rest = extended[1];
    p = /^UNC[\\/]/i.test(rest) ? '\\\\' + rest.slice(4) : rest;
  }

  if (/^[A-Za-z]:[\\/]/.test(p)) {
    let win = path.win32.normalize(p.replace(/\//g, '\\'));
    // win32.normalize keeps a trailing separator; strip it (drive
    // root `c:\` keeps its separator — it IS the root).
    if (win.length > 3 && win.endsWith('\\')) {
      win = win.slice(0, -1);
    }
    return win[0].toLowerCase() + win.slice(1);
  }

  if (/^[\\/]{2}[^\\/]/.test(p)) {
    // UNC: server and share are case-insensitive; the body is not folded.
    let win = path.win32.normalize(p.replace(/\//g, '\\'));
    if (win.length > 2 && win.endsWith('\\')) {
      win = win.slice(0, -1);
    }
    // Split \\server\share\body by hand: a regex here backtracks
    // polynomially on adversarial separator runs (CodeQL ReDoS).
    const rest = win.slice(2);
    const serverEnd = rest.indexOf('\\');
    if (serverEnd > 0) {
      const afterServer = rest.slice(serverEnd + 1);
      const shareEnd = afterServer.indexOf('\\');
      const share = shareEnd === -1 ? afterServer : afterServer.slice(0, shareEnd);
      if (share.length > 0) {
        const body = shareEnd === -1 ? '' : afterServer.slice(shareEnd);
        return '\\\\' + rest.slice(0, serverEnd).toLowerCase() + '\\' + share.toLowerCase() + body;
      }
    }
    return win;
  }

  // POSIX: strip trailing slashes, never reducing a bare root to ''.
  // Manual scan: /\/+$/ backtracks polynomially on long slash runs
  // (CodeQL ReDoS).
  if (p.length > 1) {
    let end = p.length;
    while (end > 0 && p[end - 1] === '/') {
      end--;
    }
    p = end === 0 ? '/' : p.slice(0, end);
  }
  return p;
}

/**
 * True when two repository root spellings denote the same root under
 * canonical identity ({@link canonicalRepoRootPath}): drive-letter
 * case, slash flavor, redundant separators, dot segments, UNC
 * server/share case, and extended-length prefixes fold; path-body
 * case stays significant (L14). Persisted state keyed by a pre-#95
 * root spelling (git's uppercase drive) must keep matching the
 * canonical root, so stores compare keys through this instead of
 * strict string equality.
 */
export function sameRepoRoot(a: string, b: string): boolean {
  return canonicalRepoRootPath(a) === canonicalRepoRootPath(b);
}

/**
 * Other spellings under which state for this root may have been
 * persisted before #95 canonicalized roots — for slots whose storage
 * key embeds the root path. Pre-#95 `rootUri.fsPath` carried git's
 * uppercase-drive spelling, so the derivable legacy variant of a
 * drive root is its drive-case flip. POSIX roots never changed
 * spelling, and a UNC root's legacy server/share case cannot be
 * derived from the canonical form, so both yield no legacy spellings.
 */
export function legacyRootSpellings(rootPath: string): string[] {
  if (!/^[A-Za-z]:[\\/]/.test(rootPath)) {
    return [];
  }
  const flipped =
    rootPath[0] === rootPath[0].toLowerCase()
      ? rootPath[0].toUpperCase() + rootPath.slice(1)
      : rootPath[0].toLowerCase() + rootPath.slice(1);
  return [flipped];
}

/**
 * Deepest-ancestor owner of `filePath` among `roots`, returning the
 * winning root spelling as supplied, or `undefined` when no root
 * contains the file. Windows-spelled paths compare in canonical root
 * form (#95: realpath canonicalization is host-spelling math and
 * would mangle `C:\\repo\\src\\a.ts` on POSIX, and the canonical
 * lowercase-drive root must match either drive-letter case); other
 * paths compare through the caller's `canonicalize` (realpath), so a
 * symlinked path still matches a root git reported as a realpath.
 * Ties keep the earliest root.
 */
export function deepestOwningRepoRoot(
  filePath: string,
  roots: readonly string[],
  canonicalize: (p: string) => string
): string | undefined {
  const windowsSpelled = isWindowsPathSpelling(filePath);
  const target = windowsSpelled ? canonicalRepoRootPath(filePath) : canonicalize(filePath);
  let best: string | undefined;
  let bestLen = -1;
  for (const rootFsPath of roots) {
    const root =
      windowsSpelled || isWindowsPathSpelling(rootFsPath)
        ? canonicalRepoRootPath(rootFsPath)
        : canonicalize(rootFsPath);
    const sep = isWindowsPathSpelling(root) ? '\\' : path.sep;
    const prefix = root.endsWith(sep) ? root : root + sep;
    if ((target === root || target.startsWith(prefix)) && root.length > bestLen) {
      best = rootFsPath;
      bestLen = root.length;
    }
  }
  return best;
}
