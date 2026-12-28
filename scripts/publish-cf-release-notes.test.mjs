import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildLocalizedNotesFields,
  isImmutableArtifactUpload,
  parseArgs,
  patchManifestNotes,
  shouldSkipQueuedKey,
} from './publish-cf-release.mjs';

describe('publish-cf-release localized notes helpers', () => {
  it('builds bilingual manifest fields and uses Chinese notes for landing page', () => {
    const res = buildLocalizedNotesFields({
      notesZh: '新增智能桌面小组件与四维网络诊断。',
      notesEn: 'Added smart widget deck and 4-category network diagnostics.',
    });
    assert.equal(res.defaultNotes, 'Added smart widget deck and 4-category network diagnostics.');
    assert.equal(res.landingNotes, '新增智能桌面小组件与四维网络诊断。');
    assert.deepEqual(res.fields, {
      releaseNotes: 'Added smart widget deck and 4-category network diagnostics.',
      releaseNotesZh: '新增智能桌面小组件与四维网络诊断。',
      releaseNotesEn: 'Added smart widget deck and 4-category network diagnostics.',
      releaseNotesByLocale: {
        'zh-CN': '新增智能桌面小组件与四维网络诊断。',
        en: 'Added smart widget deck and 4-category network diagnostics.',
      },
    });
  });

  it('does not fabricate releaseNotesZh/releaseNotesEn when only single --notes is provided', () => {
    const res = buildLocalizedNotesFields({ notes: 'Single language note' });
    assert.equal(res.defaultNotes, 'Single language note');
    assert.equal(res.landingNotes, 'Single language note');
    assert.deepEqual(res.fields, { releaseNotes: 'Single language note' });
  });

  it('sanitizes notesByLocale and preserves explicit locale entries', () => {
    const dirty = JSON.parse('{"__proto__":{"x":1},"ja":"日本語ノート","empty":"  "}');
    const res = buildLocalizedNotesFields({
      notesZh: '中文说明',
      notesEn: 'English notes',
      notesByLocale: dirty,
    });
    assert.equal(res.fields.releaseNotesByLocale.ja, '日本語ノート');
    assert.equal(res.fields.releaseNotesByLocale['zh-CN'], '中文说明');
    assert.equal(res.fields.releaseNotesByLocale.en, 'English notes');
    assert.equal('empty' in res.fields.releaseNotesByLocale, false);
  });

  it('patches existing manifests without losing binary metadata or clobbering disabled manifests', () => {
    const localized = buildLocalizedNotesFields({
      notesZh: '中文更新日志',
      notesEn: 'English changelog',
    });
    const winManifest = {
      ok: true,
      platform: 'win',
      version: '0.2.1',
      versionName: '0.2.1',
      sha256: 'abc123',
      deltas: [{ url: 'https://updates.rokbot.cosfoc.com/d.rbdelta', size: 123 }],
      bundleDeltas: [{ url: 'https://updates.rokbot.cosfoc.com/b.rbbundle.gz', size: 456 }],
      asar: { sha256: 'def456', size: 789 },
      releaseNotes: 'Old English',
      notes: 'Old English',
      publishedAt: '2026-12-27T00:00:00.000Z',
    };
    const patched = patchManifestNotes(winManifest, localized, { includeLegacyNotesField: true });
    assert.equal(patched.versionName, '0.2.1');
    assert.equal(patched.sha256, 'abc123');
    assert.deepEqual(patched.deltas, winManifest.deltas);
    assert.deepEqual(patched.bundleDeltas, winManifest.bundleDeltas);
    assert.deepEqual(patched.asar, winManifest.asar);
    assert.equal(patched.publishedAt, '2026-12-27T00:00:00.000Z');
    assert.equal(patched.releaseNotes, 'English changelog');
    assert.equal(patched.notes, 'English changelog');
    assert.equal(patched.releaseNotesZh, '中文更新日志');
    assert.equal(patched.releaseNotesEn, 'English changelog');
    assert.equal(patched.releaseNotesByLocale['zh-CN'], '中文更新日志');

    // Disabled manifest must be preserved untouched
    const disabled = { ok: true, disabled: true, platform: 'host', message: 'offline' };
    assert.equal(patchManifestNotes(disabled, localized), null);

    // Removing zh/en when patching with single-language note clears stale fields
    const single = buildLocalizedNotesFields({ notes: 'Only fallback' });
    const cleared = patchManifestNotes(patched, single, { includeLegacyNotesField: true });
    assert.equal(cleared.releaseNotes, 'Only fallback');
    assert.equal('releaseNotesZh' in cleared, false);
    assert.equal('releaseNotesEn' in cleared, false);
    assert.equal('releaseNotesByLocale' in cleared, false);
  });
});

describe('publish-cf-release upload optimization flags & helpers', () => {
  it('defaults to skipping latest/* copies and skipping existing immutable uploads', () => {
    const defaults = parseArgs([]);
    assert.equal(defaults.uploadLatestCopies, false);
    assert.equal(defaults.skipExisting, true);

    assert.equal(parseArgs(['--upload-latest-copies']).uploadLatestCopies, true);
    assert.equal(parseArgs(['--upload-latest-copies', '--skip-latest-copies']).uploadLatestCopies, false);
    assert.equal(parseArgs(['--force-upload']).skipExisting, false);
    assert.equal(parseArgs(['--no-skip-existing']).skipExisting, false);
    assert.equal(parseArgs(['--force-upload', '--skip-existing']).skipExisting, true);
  });

  it('skips latest/* keys unless --upload-latest-copies is enabled', () => {
    assert.equal(shouldSkipQueuedKey('latest/RokBot-android-latest.apk', { uploadLatestCopies: false }), true);
    assert.equal(shouldSkipQueuedKey('latest/RokBot-android-latest.apk', { uploadLatestCopies: true }), false);
    assert.equal(shouldSkipQueuedKey('releases/android/v0.3.3/app.apk', { uploadLatestCopies: false }), false);
    assert.equal(shouldSkipQueuedKey('android.json', { uploadLatestCopies: false }), false);
  });

  it('identifies immutable release and box artifacts accurately', () => {
    assert.equal(
      isImmutableArtifactUpload({
        key: 'releases/android/v0.3.3/RokBot-android-v0.3.3-release-signed.apk',
        cacheControl: 'public, max-age=31536000, immutable',
      }),
      true,
    );
    assert.equal(
      isImmutableArtifactUpload({
        key: 'box/0.3.3/rokbot-box-v0.3.3.tar.gz',
        cacheControl: 'public, max-age=31536000, immutable',
      }),
      true,
    );
    assert.equal(
      isImmutableArtifactUpload({
        key: 'latest/RokBot-android-latest.apk',
        cacheControl: 'public, max-age=300',
      }),
      false,
    );
    assert.equal(
      isImmutableArtifactUpload({
        key: 'android.json',
        cacheControl: 'public, max-age=60, must-revalidate',
      }),
      false,
    );
    assert.equal(
      isImmutableArtifactUpload({
        key: 'assets/site/logo.png',
        cacheControl: 'public, max-age=604800',
      }),
      false,
    );
    assert.equal(
      isImmutableArtifactUpload({
        key: 'install-host.sh',
        cacheControl: 'public, max-age=300',
      }),
      false,
    );
  });
});
