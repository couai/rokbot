import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import unittest

spec = importlib.util.spec_from_file_location('runtime_prepare', Path(__file__).resolve().parents[1] / 'release/runtime-prepare.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)

# A fake patcher that records how often it ran, optionally after sleeping, so the tests can
# observe real runs (and real overlap) instead of trusting the script's own bookkeeping.
PATCHER = """import os, sys, time
from pathlib import Path
p = Path(sys.argv[sys.argv.index('--output')+1])
if os.environ.get('PATCHER_SLEEP'):
    time.sleep(float(os.environ['PATCHER_SLEEP']))
(p/'original').mkdir(parents=True)
(p/'seed').mkdir()
(p/'original/version').write_text('7891cb0')
(p/'seed/test').write_text('patched')
with Path(os.environ['PATCHER_RUNS']).open('a') as runs:
    runs.write('run\\n')
"""


class PrepareTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.source = root / 'source'
        self.volume = root / 'volume'
        (self.source / 'recipes/host').mkdir(parents=True)
        (self.source / 'release').mkdir()
        self.manifest = self.source / 'recipes/host/manifest.json'
        self.manifest.write_text(json.dumps({'archive': {'sha256': 'a'*64, 'version': '7891cb0'}}, sort_keys=True))
        self.patcher = self.source / 'release/patch-host.py'
        self.patcher.write_text(PATCHER)
        self.runs = root / 'runs'
        self.runs.write_text('')
        os.environ['PATCHER_RUNS'] = str(self.runs)
        self.addCleanup(os.environ.pop, 'PATCHER_RUNS', None)
        self.ref = 'ghcr.io/example/patch@sha256:' + 'b'*64
        os.environ['ROKBOT_PATCH_IMAGE_ID'] = 'sha256:' + 'd'*64
        self.addCleanup(os.environ.pop, 'ROKBOT_PATCH_IMAGE_ID', None)
        self.logs = []

    def log(self, message):
        self.logs.append(message)

    def run_count(self):
        return len(self.runs.read_text().splitlines())

    def rollback(self, target=None, clean=False):
        os.environ['ROKBOT_PATCH_IMAGE_ID'] = '%064x' % 6
        module.switch(self.volume, target, clean, log=self.log)

    def prepare(self, ref=None, archive=None, image_id=None):
        # The image identity is read from the environment on every call, as in the container. Only set it
        # when a test names one, so a test that deliberately removes it still sees the real failure.
        if image_id is not None:
            os.environ['ROKBOT_PATCH_IMAGE_ID'] = image_id
        return module.prepare(self.source, self.volume, ref or self.ref, archive, log=self.log)

    def marker(self, generation=None):
        generation = generation or module.prepared_generations(self.volume)[-1]
        return json.loads((generation / '.prepared.json').read_text())

    def test_first_prepare_and_cache(self):
        self.assertFalse(self.prepare())
        live = module.prepared_generations(self.volume)[-1]
        self.assertEqual(live.name, 'r1')
        self.assertEqual((self.volume/'app').resolve(), live.resolve())
        self.assertEqual((self.volume/'app/artifacts/host-7891cb0/sand-host/version').read_text(), '7891cb0')
        self.assertEqual((self.volume/'app/seed/test').read_text(), 'patched')
        # The patcher now fails, so only a genuine reuse of the cached generation can pass.
        self.patcher.write_text('raise SystemExit(1)')
        os.environ['PATCHER_SLEEP'] = '0'
        self.assertTrue(self.prepare())
        self.assertEqual(self.run_count(), 1)
        self.assertTrue(any('current: r1' in message for message in self.logs))

    def test_new_digest_prepares_again_and_keeps_the_previous_generation(self):
        self.prepare()
        old = module.prepared_generations(self.volume)[-1]
        self.assertFalse(self.prepare(self.ref[:-1]+'c'))
        generations = module.prepared_generations(self.volume)
        self.assertEqual([g.name for g in generations], ['r1', 'r2'])
        self.assertEqual(self.run_count(), 2)
        self.assertEqual((self.volume/'app').resolve(), generations[-1].resolve())
        self.assertEqual(self.marker()['previous'], 'r1')
        self.assertTrue(old.is_dir() and (old/'seed/test').is_file())
        self.assertEqual((self.volume/'app/artifacts/host-7891cb0/sand-host/version').read_text(), '7891cb0')
        self.assertTrue(any('rollback' in message for message in self.logs))

    def test_repeat_prepare_after_a_digest_switch_reuses_the_live_generation(self):
        # Sequence that used to rebuild for nothing: prepare with image A, switch to image B, then ask
        # for B again. After the switch `app.previous` is the A-built generation, so judging staleness
        # by the rollback target made every repeat look stale and cost a full re-patch of all 267 files.
        first_id = '%064x' % 1
        second_id = '%064x' % 2
        self.prepare(image_id=first_id)
        self.assertFalse(self.prepare(self.ref[:-1]+'c', image_id=second_id))
        # The patcher now fails, so only a genuine reuse of the live generation can pass here.
        self.patcher.write_text('raise SystemExit(1)')
        os.environ['PATCHER_SLEEP'] = '0'
        self.assertTrue(self.prepare(self.ref[:-1]+'c', image_id=second_id))
        self.assertEqual(self.run_count(), 2)
        self.assertEqual([g.name for g in module.prepared_generations(self.volume)], ['r1', 'r2'])
        self.assertTrue(any('current: r2' in message for message in self.logs))

    def test_same_digest_new_revision_patches_again(self):
        self.prepare()
        # A rebuilt patch image, same upstream digest: the prepared volume must not be reused.
        self.assertFalse(self.prepare(image_id='%064x' % 3))
        self.assertEqual(self.run_count(), 2)
        self.assertEqual([g.name for g in module.prepared_generations(self.volume)], ['r1', 'r2'])
        first = json.loads((module.prepared_generations(self.volume)[0] / '.prepared.json').read_text())
        # Same upstream archive and digest; only the patch image changed, and the marker says so.
        self.assertEqual(self.marker()['inputsSha256'], first['inputsSha256'])
        self.assertNotEqual(self.marker()['cacheKey'], first['cacheKey'])

    def test_failure_leaves_the_serving_generation_and_can_retry(self):
        self.prepare()
        old = self.volume/'app'
        resolved = old.resolve()
        old_patcher = self.patcher.read_text()
        self.patcher.write_text('raise SystemExit(1)')
        with self.assertRaises(subprocess.CalledProcessError):
            self.prepare(self.ref[:-1]+'c')
        self.assertEqual((self.volume/'app').resolve(), resolved)
        self.assertEqual([g.name for g in module.prepared_generations(self.volume)], ['r1'])
        self.assertEqual([p for p in self.volume.glob('.prepare-*')], [])
        self.patcher.write_text(old_patcher)
        self.assertFalse(self.prepare(self.ref[:-1]+'c'))
        self.assertEqual(self.run_count(), 2)

    def test_mutable_tag_rejected(self):
        with self.assertRaises(ValueError):
            module.prepare(self.source, self.volume, 'ghcr.io/example/patch:latest')
        self.assertFalse(self.volume.exists())

    def test_retry_clears_abandoned_staging_directory(self):
        abandoned = self.volume / '.prepare-interrupted'
        abandoned.mkdir(parents=True)
        (abandoned / 'partial-download.tgz').write_bytes(b'partial')
        self.prepare()
        self.assertFalse(abandoned.exists())
        self.assertTrue((self.volume / 'app/.prepared.json').is_file())

    def test_identity_records_the_patch_image_and_archive(self):
        self.prepare(image_id='%064x' % 2)
        marker = self.marker()
        self.assertEqual(marker['cacheKey'], '%064x' % 2)
        self.assertEqual(len(marker['inputsSha256']), 64)
        before = marker['inputsSha256']
        # Same digests, different archive: the cached generation cannot represent it.
        self.manifest.write_text(json.dumps({'archive': {'sha256': 'a'*63 + 'b', 'version': '7891cb0'}}, sort_keys=True))
        self.assertFalse(self.prepare())
        self.assertEqual(self.run_count(), 2)
        self.assertNotEqual(self.marker()['inputsSha256'], before)
        self.assertEqual(self.marker()['previous'], 'r1')
        # A rebuild of the patch image is a new key too, even when the reference is unchanged.
        self.assertFalse(self.prepare(image_id='%064x' % 4))
        self.assertEqual(self.marker()['cacheKey'], '%064x' % 4)
        self.assertEqual(self.run_count(), 3)

    def test_local_build_reference_is_accepted(self):
        # `build-patch-image.sh` keeps the reference at `<name>@local` and names the build through
        # ROKBOT_PATCH_IMAGE_ID, which is what RUNTIME-PATCH.md tells a local test to export.
        self.ref = 'local/rokbot-patch@local'
        os.environ['ROKBOT_PATCH_IMAGE_ID'] = '%064x' % 5
        self.assertFalse(self.prepare())
        self.assertEqual(self.run_count(), 1)
        self.assertTrue(self.prepare())
        self.assertEqual(self.run_count(), 1)

    def test_unknown_patch_image_is_rejected(self):
        self.ref = 'local/rokbot-patch@local'
        os.environ.pop('ROKBOT_PATCH_IMAGE_ID')
        with self.assertRaises(ValueError) as error:
            self.prepare()
        self.assertIn('ROKBOT_PATCH_IMAGE_ID', str(error.exception))
        self.assertFalse(self.volume.exists())

    def test_concurrent_prepares_do_not_destroy_each_other(self):
        os.environ['PATCHER_SLEEP'] = '1.5'
        self.addCleanup(os.environ.pop, 'PATCHER_SLEEP', None)
        results = []
        def worker():
            try:
                results.append(self.prepare())
            except BaseException as error:  # noqa: BLE001 - the assertion below reports it
                results.append(error)
        threads = [threading.Thread(target=worker) for _ in range(2)]
        started = time.monotonic()
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        elapsed = time.monotonic() - started
        self.assertEqual([r for r in results if isinstance(r, BaseException)], [])
        # Both ran the same inputs, so the second waited for the first and reused its result.
        self.assertEqual(results.count(False), 1)
        self.assertIn(results.count(True), (0, 1))
        self.assertEqual(self.run_count(), 1)
        self.assertGreaterEqual(elapsed, 1.5)
        self.assertEqual([g.name for g in module.prepared_generations(self.volume)], ['r1'])
        self.assertEqual([p for p in self.volume.glob('.prepare-*')], [])

    def test_concurrent_prepares_of_different_releases_both_land(self):
        os.environ['PATCHER_SLEEP'] = '1'
        self.addCleanup(os.environ.pop, 'PATCHER_SLEEP', None)
        results = []
        def worker(ref):
            try:
                results.append(self.prepare(ref))
            except BaseException as error:  # noqa: BLE001 - the assertion below reports it
                results.append(error)
        threads = [threading.Thread(target=worker, args=(self.ref[:-1] + suffix,)) for suffix in 'cf']
        for thread in threads:
            thread.start()
        for thread in threads:
            thread.join()
        self.assertEqual([r for r in results if isinstance(r, BaseException)], [])
        self.assertEqual(sorted(results), [False, False])
        self.assertEqual(self.run_count(), 2)
        self.assertEqual([g.name for g in module.prepared_generations(self.volume)], ['r1', 'r2'])
        # Generation numbers come from the directory a run creates, not the one it saw when it
        # started, so either run may be the one that r2 points back to.
        self.assertIn(self.marker()['previous'], ('r1', 'r2'))


    def test_rollback_switches_back_and_the_next_rollback_goes_further(self):
        self.prepare()
        self.prepare(image_id='%064x' % 2)
        self.prepare(image_id='%064x' % 3)
        # Keeping two generations for rollback: r1 is already gone, r3 is live.
        self.assertEqual([g.name for g in module.prepared_generations(self.volume)], ['r2', 'r3'])
        self.rollback()
        self.assertEqual(os.readlink(self.volume/'app'), 'r2')
        self.assertEqual(os.readlink(self.volume/'app.previous'), 'r3')
        self.rollback()  # no name given: the link says what the live generation replaced
        self.assertEqual(os.readlink(self.volume/'app'), 'r3')
        self.assertEqual(os.readlink(self.volume/'app.previous'), 'r2')
        self.rollback('r2')
        self.assertEqual(os.readlink(self.volume/'app'), 'r2')
        self.assertEqual(self.run_count(), 3)

    def test_rollback_refuses_a_missing_generation(self):
        self.prepare()
        with self.assertRaises(ValueError):
            self.rollback('r2')
        self.assertEqual(os.readlink(self.volume/'app'), 'r1')

    def test_rollback_with_clean_drops_the_newer_generations(self):
        self.prepare()
        self.prepare(image_id='%064x' % 2)
        self.prepare(image_id='%064x' % 3)
        self.prepare(image_id='%064x' % 6)
        self.assertEqual(os.readlink(self.volume/'app'), 'r4')
        self.assertEqual(sorted(g.name for g in module.prepared_generations(self.volume)), ['r3', 'r4'])
        self.rollback('r3', clean=True)
        self.assertEqual(os.readlink(self.volume/'app'), 'r3')
        # The replaced generation is kept, so this rollback can be undone; the rest is dropped.
        self.assertEqual([g.name for g in module.prepared_generations(self.volume)], ['r3', 'r4'])
        # After a clean rollback the release can be prepared again, into the next generation.
        self.assertFalse(self.prepare(image_id='%064x' % 7))
        self.assertEqual(os.readlink(self.volume/'app'), 'r5')

    def test_keeps_two_generations_only(self):
        for index in range(4):
            self.prepare(image_id='%064x' % (index + 1))
        # Kept between runs: the live one and the one before it (one is allowed to overlap).
        self.assertLessEqual(len(module.prepared_generations(self.volume)), 3)
        self.assertEqual(os.readlink(self.volume/'app'), 'r4')
        self.assertTrue((self.volume/'r3').is_dir())

    def test_old_layout_without_generations_is_prepared_again(self):
        (self.volume/'app').mkdir(parents=True)
        (self.volume/'app/.prepared.json').write_text('{}')
        self.prepare()
        self.assertEqual(os.readlink(self.volume/'app'), 'r1')


if __name__ == '__main__':
    unittest.main()
