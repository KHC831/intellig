/**
 * #95 — duplicated log records on Windows (empirically confirmed
 * 2026-12-20 by reporter qianyun210603).
 *
 * `git rev-parse --show-toplevel` prints `D:/Documents/GitHub/whisperX`
 * (uppercase drive); discovery stores that spelling (`getRepositoryRoot`
 * -> `fromGitPath` only `path.normalize`s it). VS Code's
 * `Uri.fsPath` lowercases the drive letter, so any path derived from a
 * `rootUri` — `reloadRepository`, workspace folders, watcher events —
 * spells the same repo `d:\Documents\GitHub\whisperX`. The reporter's
 * fresh-window log shows BOTH `repository discovered` lines ~0.1s
 * apart during startup: GitService keyed its registry by the raw
 * string, so the second spelling registered the same repo twice
 * (second watcher set, merged all-roots log, every commit twice).
 *
 * These specs drive GitService with Windows spellings as plain
 * strings, so they run on any host. That matters: the mock
 * `Uri.fsPath` is verbatim (it does not lowercase the drive like real
 * VS Code), which is exactly why the existing suite never saw the
 * split — the two spellings have to be supplied explicitly.
 *
 * Contract pinned here (consistent with `normalizeRepoPathString`,
 * spec L14, extended to a valid fs spelling):
 *   IN scope — drive-letter case (both directions), slash flavor,
 *   mixed/redundant separators, dot segments, trailing separators,
 *   drive root, UNC server/share case + slash flavor, extended-length
 *   (`\\?\`) prefixes, POSIX trailing separator.
 *   OUT of scope (pinned distinct) — path-body case (`C:\Repo` vs
 *   `c:\repo`: L14 folds only the drive letter; git and VS Code both
 *   preserve body case, so the sources never disagree there),
 *   drive-relative paths (`C:repo`), POSIX case and backslashes
 *   (significant on POSIX).
 */

import '../../setup';
import * as assert from 'assert';
import * as path from 'path';
import { okAsync, ResultAsync } from 'neverthrow';
import { GitService } from '../../../src/git-core/GitService';
import { GitError } from '../../../src/git-core/errors';
import type { IRepository } from '../../../src/git-core/interfaces/IGitService';
import type { IRepoScanFs } from '../../../src/git-core/repoScan';
import * as vscodeMock from '../../mocks/vscode';

const { Uri, workspace, fireWorkspaceFoldersChange, getCreatedFileSystemWatchers } = vscodeMock;

class StubGitCli {
  public readonly rootByPath: Map<string, string | undefined> = new Map();
  public readonly rootQueue: (string | undefined)[] = [];
  public readonly execCalls: string[][] = [];
  public execGate: Promise<void> | undefined;

  getRepositoryRoot(p: string): ResultAsync<string | undefined, GitError> {
    if (this.rootQueue.length > 0) {
      return okAsync(this.rootQueue.shift());
    }
    return okAsync(this.rootByPath.get(p));
  }

  async exec(
    args: string[]
  ): Promise<{ exitCode: number; stdout: string; stderr: string; combined: string }> {
    this.execCalls.push(args);
    if (this.execGate) {
      await this.execGate;
    }
    return { exitCode: 0, stdout: '', stderr: '', combined: '' };
  }

  get onCommandExecuted(): () => { dispose: () => void } {
    return (): { dispose: () => void } => ({ dispose: (): void => {} });
  }

  dispose(): void {}
}

interface Surface {
  _gitCli: StubGitCli;
  _repoScanFs: IRepoScanFs;
  _repoScanPath: Pick<typeof path, 'join' | 'normalize'>;
  _repositories: Map<string, unknown>;
  _fileWatchers: Map<string, unknown>;
  _newRepoWatchers: Map<string, unknown>;
  _refreshTimers: Map<string, ReturnType<typeof setTimeout>>;
  _reloading: Map<string, Promise<IRepository>>;
  _removedRoots: Set<string>;
  _defaultBranchCache: Map<string, string | undefined>;
  _lastEventedRefreshAt: Map<string, number>;
  loadRepository(rootPath: string): Promise<IRepository>;
  discoverRepository(folderPath: string): Promise<void>;
  setupRepositoryWatcher(rootPath: string): void;
  setupNewRepoWatcher(folderPath: string): void;
  removeRepositoryWatcher(rootPath: string): void;
  getCachedRepository(p: string): IRepository | undefined;
  invalidateCache(rootPath: string): void;
  _enrollReload(rootPath: string, p: Promise<IRepository>): Promise<IRepository>;
  _performDebouncedRefresh(rootPath: string): Promise<void>;
}

function repoAt(fsPath: string): IRepository {
  return { rootUri: Uri.file(fsPath), state: 'idle', remotes: [] } as IRepository;
}

function folder(p: string): { uri: ReturnType<typeof Uri.file>; name: string; index: number } {
  return { uri: Uri.file(p), name: p, index: 0 };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((r) => setImmediate(r));
  }
}

describe('GitService Windows root-spelling identity (#95)', () => {
  let gitService: GitService;
  let stubCli: StubGitCli;
  let surface: Surface;

  beforeEach(() => {
    workspace.workspaceFolders = undefined;
    stubCli = new StubGitCli();
    gitService = new GitService();
    surface = gitService as unknown as Surface;
    surface._gitCli = stubCli;
  });

  afterEach(() => {
    workspace.workspaceFolders = undefined;
    gitService.dispose();
  });

  function roots(): string[] {
    return gitService
      .getRepositories()
      .map((r) => r.rootUri.fsPath)
      .sort();
  }

  // ============================================
  // Spelling variants: one repo, however spelled
  // ============================================

  const sameRepoSpellings: [string, string, string, string][] = [
    // [label, discovery spelling, reload spelling, canonical rootUri]
    [
      'reporter case: git uppercase drive, VS Code lowercase drive',
      'D:\\Documents\\GitHub\\whisperX',
      'd:\\Documents\\GitHub\\whisperX',
      'd:\\Documents\\GitHub\\whisperX',
    ],
    ['reverse direction: lowercase first, uppercase reload', 'c:\\repo', 'C:\\repo', 'c:\\repo'],
    ['forward-slash git spelling vs backslash fsPath', 'C:/repo', 'c:\\repo', 'c:\\repo'],
    ['trailing separator', 'C:\\repo\\', 'c:\\repo', 'c:\\repo'],
    ['redundant separators', 'C:\\\\repo', 'c:\\repo', 'c:\\repo'],
    ['dot segment', 'C:\\repo\\.', 'c:\\repo', 'c:\\repo'],
    ['dot-dot segment', 'C:\\other\\..\\repo', 'c:\\repo', 'c:\\repo'],
    ['mixed separators', 'C:/repo\\sub', 'c:\\repo\\sub', 'c:\\repo\\sub'],
    ['drive root', 'C:\\', 'c:/', 'c:\\'],
    [
      'UNC server/share case and slash flavor',
      '\\\\Server\\Share\\repo',
      '//server/share/repo',
      '\\\\server\\share\\repo',
    ],
    ['extended-length drive prefix', '\\\\?\\C:\\repo', 'c:\\repo', 'c:\\repo'],
    [
      'extended-length UNC prefix',
      '\\\\?\\UNC\\Server\\Share\\repo',
      '\\\\server\\share\\repo',
      '\\\\server\\share\\repo',
    ],
    ['POSIX trailing separator', '/work/repo/', '/work/repo', '/work/repo'],
  ];

  for (const [label, discovery, reload, canonical] of sameRepoSpellings) {
    it(`collapses spellings: ${label}`, async () => {
      const fired: string[] = [];
      const sub = gitService.onDidChangeRepository((r) => fired.push(r.rootUri.fsPath));
      try {
        await surface.loadRepository(discovery);
        await gitService.reloadRepository(repoAt(reload));
      } finally {
        sub.dispose();
      }

      assert.deepStrictEqual(
        roots(),
        [canonical],
        'the same repo under two spellings must register once, under the canonical spelling'
      );
      assert.strictEqual(surface._fileWatchers.size, 1, 'no second watcher set');
      assert.deepStrictEqual(
        [...surface._fileWatchers.keys()],
        [canonical],
        'watcher key is the canonical spelling'
      );
      assert.strictEqual(
        fired.filter((p) => p === canonical).length,
        2,
        'discovery fire + reload fire, both for the one canonical repo'
      );
    });
  }

  // ============================================
  // Distinctness: canonicalization must not merge different repos
  // ============================================

  const distinctRepos: [string, string, string][] = [
    ['path-body case is preserved (L14 folds only the drive)', 'C:\\Repo', 'c:\\repo'],
    ['different drives', 'C:\\repo', 'D:\\repo'],
    ['sibling prefix names', 'C:\\repo', 'c:\\repo2'],
    ['nested repo is a different repo from its parent', 'C:\\work', 'c:\\work\\proj'],
    ['POSIX case is significant', '/work/Repo', '/work/repo'],
    ['POSIX backslash is a filename character', '/work/re\\po', '/work/re/po'],
    ['drive-relative path is not the drive-absolute root', 'C:repo', 'c:\\repo'],
  ];

  for (const [label, a, b] of distinctRepos) {
    it(`keeps distinct: ${label}`, async () => {
      await surface.loadRepository(a);
      await surface.loadRepository(b);

      assert.strictEqual(
        gitService.getRepositories().length,
        2,
        `${a} and ${b} are different repos and must not merge`
      );
      assert.strictEqual(surface._fileWatchers.size, 2);
    });
  }

  // ============================================
  // Entry points agree on identity
  // ============================================

  it('getRepository(rootUri) hits the cache across drive-letter case', async () => {
    await surface.loadRepository('c:\\repo');
    const execsBefore = stubCli.execCalls.length;

    const hit = await gitService.getRepository(Uri.file('C:\\repo'));

    assert.strictEqual(hit?.rootUri.fsPath, 'c:\\repo');
    assert.strictEqual(
      stubCli.execCalls.length,
      execsBefore,
      'a cache hit must not spawn a fresh load'
    );
    assert.strictEqual(gitService.getRepositories().length, 1);
  });

  it('getRepository(fileUri) finds the owning repo across drive-letter case', async () => {
    await surface.loadRepository('c:\\repo');

    const owner = await gitService.getRepository(Uri.file('C:\\repo\\src\\a.ts'));

    assert.strictEqual(owner?.rootUri.fsPath, 'c:\\repo');
    assert.strictEqual(gitService.getRepositories().length, 1);
  });

  it('concurrent getRepository calls coalesce when git spells the root both ways', async () => {
    // First probe answers git's uppercase spelling, second VS Code's
    // lowercase one; the in-flight load must be shared, not duplicated.
    stubCli.rootQueue.push('C:\\repo', 'c:\\repo');
    let release!: () => void;
    stubCli.execGate = new Promise<void>((r) => {
      release = r;
    });

    const first = gitService.getRepository(Uri.file('C:\\repo\\a.ts'));
    const second = gitService.getRepository(Uri.file('c:\\repo\\b.ts'));
    await flush();
    release();
    const [a, b] = await Promise.all([first, second]);

    assert.strictEqual(a?.rootUri.fsPath, 'c:\\repo');
    assert.strictEqual(b?.rootUri.fsPath, 'c:\\repo');
    assert.strictEqual(gitService.getRepositories().length, 1);
    assert.strictEqual(
      stubCli.execCalls.filter((args) => args[0] === 'symbolic-ref').length,
      1,
      'one load storm, shared by both callers'
    );
  });

  it('invalidateCache via the other spelling marks the entry stale', async () => {
    await surface.loadRepository('C:\\repo');
    assert.ok(surface.getCachedRepository('c:\\repo'), 'fresh entry is cached');

    surface.invalidateCache('c:\\repo');

    assert.strictEqual(
      surface.getCachedRepository('C:\\repo'),
      undefined,
      'invalidation under either spelling must stale the one entry'
    );
    assert.strictEqual(
      gitService.getRepositories().length,
      1,
      'invalidation keeps membership; only removal evicts'
    );
  });

  it('discoverRepository dedupes a git-spelled root against the folder spelling', async () => {
    surface._repoScanPath = path.win32;
    surface._repoScanFs = {
      async readdir(
        p: string
      ): Promise<
        { name: string; isDirectory(): boolean; isSymbolicLink(): boolean; isFile(): boolean }[]
      > {
        const children = p === 'c:\\work' ? ['proj'] : [];
        return children.map((name) => ({
          name,
          isDirectory: (): boolean => true,
          isSymbolicLink: (): boolean => false,
          isFile: (): boolean => false,
        }));
      },
      async realpath(p: string): Promise<string> {
        return p;
      },
    };
    stubCli.rootByPath.set('c:\\work', undefined);
    // The scan joins folder+child in the folder's (lowercase) spelling,
    // but git reports the root back uppercase.
    stubCli.rootByPath.set('c:\\work\\proj', 'C:\\work\\proj');

    const fired: string[] = [];
    const sub = gitService.onDidChangeRepository((r) => fired.push(r.rootUri.fsPath));
    try {
      await surface.discoverRepository('C:\\work');
      await surface.discoverRepository('c:/work/');
    } finally {
      sub.dispose();
    }

    assert.deepStrictEqual(roots(), ['c:\\work\\proj']);
    assert.deepStrictEqual(fired, ['c:\\work\\proj'], 'second scan must not re-announce the repo');
    assert.deepStrictEqual(
      [...surface._newRepoWatchers.keys()],
      ['c:\\work'],
      'one new-repo watcher, keyed canonically, across folder spellings'
    );
  });

  it('setupRepositoryWatcher / setupNewRepoWatcher dedupe across spellings', () => {
    surface.setupRepositoryWatcher('C:\\repo');
    const first = surface._fileWatchers.get('c:\\repo');
    surface.setupRepositoryWatcher('c:/repo/');
    assert.strictEqual(surface._fileWatchers.size, 1);
    assert.strictEqual(
      surface._fileWatchers.get('c:\\repo'),
      first,
      'second call short-circuits and preserves the original watcher array'
    );

    surface.setupNewRepoWatcher('C:\\work');
    surface.setupNewRepoWatcher('c:\\work');
    assert.deepStrictEqual([...surface._newRepoWatchers.keys()], ['c:\\work']);
  });

  it('new-repo watcher create for a known repo (other spelling) does not re-register it', async () => {
    await surface.loadRepository('c:\\work\\proj');
    surface.setupNewRepoWatcher('C:\\work');
    const watcher = getCreatedFileSystemWatchers()
      .filter((w) => typeof w._pattern !== 'string' && w._pattern.pattern === '**/.git')
      .pop();
    assert.ok(watcher, 'new-repo watcher installed');

    watcher._fireCreate(Uri.file('C:\\work\\proj\\.git'));
    await flush();

    assert.deepStrictEqual(roots(), ['c:\\work\\proj']);
  });

  it('new-repo watcher delete evicts the repo across spellings', async () => {
    surface._repoScanFs = {
      async readdir(): Promise<never[]> {
        return [];
      },
      async realpath(p: string): Promise<string> {
        throw new Error(`gone: ${p}`);
      },
    };
    await surface.loadRepository('c:\\work\\proj');
    surface.setupNewRepoWatcher('c:\\work');
    const watcher = getCreatedFileSystemWatchers()
      .filter((w) => typeof w._pattern !== 'string' && w._pattern.pattern === '**/.git')
      .pop();
    assert.ok(watcher, 'new-repo watcher installed');

    watcher._fireDelete(Uri.file('C:\\work\\proj\\.git'));
    await flush();

    assert.deepStrictEqual(roots(), [], 'deleted repo is evicted under either spelling');
  });

  it('removal tombstones the repo under both spellings (reload + debounced refresh)', async () => {
    await surface.loadRepository('C:\\repo');
    surface.removeRepositoryWatcher('c:\\repo');
    assert.deepStrictEqual(roots(), []);

    const reloaded = await gitService.reloadRepository(repoAt('C:\\repo'));
    assert.strictEqual(reloaded, undefined, 'late reload must not resurrect a removed repo');
    await surface._performDebouncedRefresh('C:\\repo');
    assert.deepStrictEqual(roots(), [], 'queued watcher refresh must not resurrect it either');
  });

  it('removing a parent folder evicts nested repos but not sibling-prefix repos', async () => {
    await surface.loadRepository('C:\\work\\proj');
    await surface.loadRepository('C:\\workspace\\proj');
    await surface.loadRepository('C:\\other');
    surface._refreshTimers.set(
      'c:\\work\\proj',
      setTimeout(() => {}, 60_000)
    );

    surface.removeRepositoryWatcher('c:\\work');

    assert.deepStrictEqual(roots(), ['c:\\other', 'c:\\workspace\\proj']);
    assert.strictEqual(surface._refreshTimers.size, 0, 'nested repo debounce timer cleared');
    assert.ok(
      ![...surface._defaultBranchCache.keys()].includes('c:\\work\\proj'),
      'nested repo default-branch cache cleared'
    );
    const reloaded = await gitService.reloadRepository(repoAt('C:\\work\\proj'));
    assert.strictEqual(reloaded, undefined, 'nested repo stays tombstoned under either spelling');
  });

  it('an in-flight load removed under the other spelling does not resurrect the repo', async () => {
    let release!: () => void;
    stubCli.execGate = new Promise<void>((r) => {
      release = r;
    });
    const load = surface._enrollReload('C:\\repo', surface.loadRepository('C:\\repo'));
    await flush();

    surface.removeRepositoryWatcher('c:\\repo');
    release();
    await load;

    assert.deepStrictEqual(roots(), [], 'removal generation guard sees through the spelling');
  });

  it('workspace-folder reconciliation matches present/removed folders across spellings', async () => {
    await surface.loadRepository('C:\\repo');

    // Spurious removal: folder still present, spelled lowercase in the
    // live set and uppercase in the event delta. Must NOT tombstone.
    workspace.workspaceFolders = [folder('c:\\repo')];
    fireWorkspaceFoldersChange({ removed: [folder('C:\\repo')], added: [] });
    await flush();
    assert.deepStrictEqual(roots(), ['c:\\repo'], 'still-present folder keeps its repo');

    // Genuine removal, event spelled uppercase: must evict.
    workspace.workspaceFolders = [];
    const removed: string[] = [];
    const sub = gitService.onDidRemoveRepository((r) => removed.push(r.rootUri.fsPath));
    try {
      fireWorkspaceFoldersChange({ removed: [folder('C:\\repo')], added: [] });
      await flush();
    } finally {
      sub.dispose();
    }
    assert.deepStrictEqual(roots(), []);
    assert.deepStrictEqual(removed, ['c:\\repo']);
  });

  it('withIndexLock serializes across spellings but not across drives', async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });

    const first = gitService.withIndexLock('C:\\repo', async () => {
      order.push('first:start');
      await gate;
      order.push('first:end');
    });
    const second = gitService.withIndexLock('c:\\repo', async () => {
      order.push('second');
    });
    const otherDrive = gitService.withIndexLock('D:\\repo', async () => {
      order.push('other-drive');
    });
    await flush();

    assert.deepStrictEqual(
      order,
      ['first:start', 'other-drive'],
      'same repo under the other spelling waits; a different drive does not'
    );
    release();
    await Promise.all([first, second, otherDrive]);
    assert.deepStrictEqual(order, ['first:start', 'other-drive', 'first:end', 'second']);
  });

  it('per-root caches hold one canonical entry across spellings', async () => {
    await surface.loadRepository('C:\\repo');
    await gitService.reloadRepository(repoAt('c:\\repo'));
    await gitService.reloadRepository(repoAt('C:/repo'));

    assert.deepStrictEqual([...surface._defaultBranchCache.keys()], ['c:\\repo']);
    assert.deepStrictEqual([...surface._lastEventedRefreshAt.keys()], ['c:\\repo']);
    assert.strictEqual(surface._reloading.size, 0, 'in-flight entries clear after settle');
  });
});
