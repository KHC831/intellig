/**
 * Apply Patch dialog persistence + preview-check summarisation.
 *
 * The dialog reopened with hardcoded defaults every time and its "Preview"
 * only dumped raw text; these cover the persisted settings slot and the
 * per-file verdict the preview now renders.
 */
import '../../setup';
import * as assert from 'assert';
import {
  applyPatchSettingsSlot,
  validateApplyPatchSettings,
  previewFileResult,
  type IApplyPatchSettings,
} from '../../../src/patches/applyPatchSettings';
import { applyBlockedReason } from '../../../src/patches/applyPatchValidation';
import { loadPersisted, savePersisted } from '../../../src/utils/persistedState';
import type { MementoLike } from '../../../src/utils/persistedState';

function makeMemento(): MementoLike & { store: Map<string, unknown> } {
  const store = new Map<string, unknown>();
  return {
    store,
    get<T>(key: string): T | undefined {
      return store.get(key) as T | undefined;
    },
    update(key: string, value: unknown): Thenable<void> {
      store.set(key, value);
      return Promise.resolve();
    },
  };
}

describe('validateApplyPatchSettings', () => {
  it('accepts a full settings object', () => {
    const settings: IApplyPatchSettings = {
      lastPatchDir: '/patches',
      stripLevel: 2,
      baseDir: 'sub',
      useAm: true,
    };

    assert.deepStrictEqual(validateApplyPatchSettings(settings), settings);
  });

  it('drops individually-invalid fields rather than the whole blob', () => {
    const out = validateApplyPatchSettings({
      lastPatchDir: 42,
      stripLevel: 'two',
      baseDir: 'sub',
      useAm: 'yes',
    });

    assert.deepStrictEqual(out, { baseDir: 'sub' });
  });

  it('rejects an out-of-range strip level', () => {
    assert.deepStrictEqual(validateApplyPatchSettings({ stripLevel: -1 }), {});
    assert.deepStrictEqual(validateApplyPatchSettings({ stripLevel: 99 }), {});
  });

  it('rejects junk shapes', () => {
    assert.strictEqual(validateApplyPatchSettings(null), undefined);
    assert.strictEqual(validateApplyPatchSettings('nope'), undefined);
    assert.strictEqual(validateApplyPatchSettings([1]), undefined);
  });

  it('round-trips through the persisted slot', async () => {
    const memento = makeMemento();
    const settings: IApplyPatchSettings = { stripLevel: 0, useAm: false };

    await savePersisted(memento, applyPatchSettingsSlot('/work/alpha'), settings);

    assert.deepStrictEqual(loadPersisted(memento, applyPatchSettingsSlot('/work/alpha')), settings);
  });

  it('keeps one repository settings out of another', async () => {
    // baseDir becomes `git apply --directory`; repo A's subdirectory is
    // meaningless (or destructive) in repo B.
    const memento = makeMemento();

    await savePersisted(memento, applyPatchSettingsSlot('/work/alpha'), { baseDir: 'alpha-sub' });

    assert.strictEqual(
      loadPersisted(memento, applyPatchSettingsSlot('/work/beta')),
      undefined,
      'repo B starts from the defaults'
    );
  });

  it('loads settings saved under the pre-#95 uppercase-drive root key', async () => {
    // Pre-#95 the slot key embedded git's uppercase-drive root spelling;
    // post-#95 the canonical root is lowercase-drive. Settings must
    // survive the upgrade, then converge onto the canonical key.
    const memento = makeMemento();
    const settings: IApplyPatchSettings = { stripLevel: 2, useAm: true };
    memento.store.set('intellig.patch.applySettings:D:\\repo', { v: 1, data: settings });

    assert.deepStrictEqual(loadPersisted(memento, applyPatchSettingsSlot('d:\\repo')), settings);

    await savePersisted(memento, applyPatchSettingsSlot('d:\\repo'), settings);
    assert.strictEqual(
      memento.store.get('intellig.patch.applySettings:D:\\repo'),
      undefined,
      'legacy key cleared on save'
    );
    assert.deepStrictEqual(loadPersisted(memento, applyPatchSettingsSlot('d:\\repo')), settings);
  });
});

/**
 * The three results a `check: true` apply can return, in the shapes
 * PatchService actually produces from `git apply --3way --check --verbose`:
 * a clean merge, a merge needing conflict markers (git names the file in its
 * per-file prose while still exiting 0), and a patch that cannot apply.
 */
describe('previewFileResult', () => {
  it('reports a clean check as applying', () => {
    const out = previewFileResult('a.ts', { success: true, appliedFiles: ['a.ts'] });

    assert.deepStrictEqual(out, { path: 'a.ts', status: 'ok' });
  });

  it('carries the sanitised git reason when a file will not apply', () => {
    const out = previewFileResult('a.ts', {
      success: false,
      appliedFiles: [],
      stderr: 'error: patch failed: a.ts:1\nerror: a.ts: patch does not apply',
    });

    assert.strictEqual(out.status, 'fails');
    assert.match(out.message ?? '', /does not apply/);
  });

  it('names conflicts explicitly rather than leaving a bare failure', () => {
    const out = previewFileResult('a.ts', {
      success: false,
      appliedFiles: ['a.ts'],
      conflicts: [{ path: 'a.ts', resolved: false }],
    });

    assert.strictEqual(out.status, 'conflicts');
    assert.match(out.message ?? '', /conflict/i);
  });

  it('falls back to a generic reason when git said nothing', () => {
    const out = previewFileResult('a.ts', { success: false, appliedFiles: [] });

    assert.strictEqual(out.status, 'fails');
    assert.ok((out.message ?? '').length > 0, 'a failure always carries a reason');
  });
});

describe('previewFileResult — conflicts are their own verdict', () => {
  it('a clean check reports status ok', () => {
    assert.strictEqual(
      previewFileResult('a.ts', { success: true, appliedFiles: ['a.ts'] }).status,
      'ok'
    );
  });

  it('a conflicted-but-appliable file is NOT painted as a failure', () => {
    // The user's next move differs: a conflicting file still lands, with
    // markers to resolve. Sharing the failure verdict with "will not apply"
    // makes the two indistinguishable in the pane.
    const out = previewFileResult('a.ts', {
      success: false,
      appliedFiles: ['a.ts'],
      conflicts: [{ path: 'a.ts', resolved: false }],
    });
    assert.strictEqual(out.status, 'conflicts');
  });

  it('a patch that cannot apply reports status fails', () => {
    const out = previewFileResult('a.ts', {
      success: false,
      appliedFiles: [],
      stderr: 'error: a.ts: patch does not apply',
    });
    assert.strictEqual(out.status, 'fails');
  });
});

describe('applyBlockedReason', () => {
  it('is ready for a chosen file with a valid strip level', () => {
    assert.strictEqual(
      applyBlockedReason({ useClipboard: false, patchPath: '/x.patch', stripLevel: 1 }),
      undefined
    );
  });

  it('is ready for the clipboard source with no file chosen', () => {
    assert.strictEqual(applyBlockedReason({ useClipboard: true, stripLevel: 1 }), undefined);
  });

  it('blocks a file source with no file chosen', () => {
    const reason = applyBlockedReason({ useClipboard: false, stripLevel: 1 });

    assert.match(reason ?? '', /patch file/i);
  });

  it('blocks an invalid strip level', () => {
    const reason = applyBlockedReason({ useClipboard: true, stripLevel: Number.NaN });

    assert.match(reason ?? '', /strip/i);
  });
});
