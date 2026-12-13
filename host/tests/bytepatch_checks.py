import hashlib
import io
import importlib.util
import json
import base64
import os
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'release'))
import bytepatch

PATCH_HOST = Path(__file__).resolve().parents[1] / 'release' / 'patch-host.py'
PATCH_HOST_SPEC = importlib.util.spec_from_file_location('patch_host', PATCH_HOST)
patch_host = importlib.util.module_from_spec(PATCH_HOST_SPEC)
PATCH_HOST_SPEC.loader.exec_module(patch_host)


def pinned_host_archive(member_name='sand-host/host-main.cjs'):
    manifest = json.loads((Path(__file__).resolve().parents[1] / 'recipes' / 'host' / 'manifest.json').read_text())
    configured = os.environ.get('ROKBOT_TEST_HOST_ARCHIVE') or os.environ.get('PROKBOT_TEST_HOST_ARCHIVE')
    candidates = [Path(configured).expanduser()] if configured else [
        Path(__file__).resolve().parents[2] / 'inputs' / 'host' / f"sand-host-bundle-{manifest['archive']['version']}.tgz",
    ]
    for path in candidates:
        if path.is_file() and bytepatch.file_digest(path) == manifest['archive']['sha256']:
            with tarfile.open(path, 'r:gz') as archive:
                member = archive.extractfile(member_name)
                if member is None:
                    raise ValueError(f'Pinned Host archive has no {member_name}')
                return member.read()
    return None


class PinnedPatchTests(unittest.TestCase):
    def setUp(self):
        self.raw = bytes(range(256)) * 8
        self.target = self.raw[:300] + b'project addition' + self.raw[500:]
        self.recipe = bytepatch.create(self.raw, self.target)

    def test_many_targets_share_one_source_hash_but_each_recipe_checks_its_pin(self):
        with patch.object(bytepatch, 'digest', wraps=bytepatch.digest) as fingerprint:
            source = bytepatch.PatchSource(self.raw)
            for _ in range(3):
                output = io.BytesIO()
                source.write_verified(self.recipe, output)
                self.assertEqual(output.getvalue(), self.target)
            self.assertEqual(sum(call.args == (self.raw,) for call in fingerprint.call_args_list), 1)
        for changed in ({'sourceSha256': '0' * 64}, {'sourceBytes': 2}, {'targetSha256': '0' * 64},
                        {'targetBytes': 1}, {'ops': [['copy', 0, len(self.raw) + 1]]}):
            with self.subTest(changed=changed), self.assertRaises(ValueError):
                source.write_verified({**self.recipe, **changed}, io.BytesIO())

    def test_cached_source_cannot_be_changed_after_verification(self):
        buf = bytearray(self.raw)
        source = bytepatch.PatchSource(buf)
        buf[0] ^= 1
        output = io.BytesIO()
        source.write_verified(self.recipe, output)
        self.assertEqual(output.getvalue(), self.target)

    def test_archive_digest_does_not_load_the_entire_file(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / 'input.bin'
            data = self.raw * 2048
            path.write_bytes(data)
            with patch.object(Path, 'read_bytes', side_effect=AssertionError('unbounded file read')):
                self.assertEqual(bytepatch.file_digest(path), hashlib.sha256(data).hexdigest())

    def test_reliability_manifest_checks_generated_file_digests(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp) / 'release-reliability'
            directory.mkdir()
            content = b'prepared output'
            (directory / 'module.mjs').write_bytes(content)
            manifest = {
                'digest': 'a' * 64,
                'files': [{'name': 'module.mjs', 'sha256': hashlib.sha256(content).hexdigest()}],
            }
            (directory / 'manifest.json').write_text(json.dumps(manifest))
            patch_host.verify_reliability_manifest(Path(tmp))
            (directory / 'module.mjs').write_bytes(b'changed output')
            with self.assertRaisesRegex(ValueError, 'Prepared reliability manifest mismatch: module.mjs'):
                patch_host.verify_reliability_manifest(Path(tmp))

    def test_tool_stream_recipe_waits_for_both_error_branches(self):
        recipe = bytepatch.load(Path(__file__).resolve().parents[1] / 'recipes' / 'host' /
                                'release-reliability__sand-eval-library-reliable.cjs.gbp.gz')
        additions = b''.join(base64.b64decode(operation[1]) for operation in recipe['ops'] if operation[0] == 'add')
        self.assertIn(b'await Promise.allSettled([n.throw(i),r.close()])', additions)
        self.assertIn(b'.catch(()=>', additions)
        source = pinned_host_archive('sand-host/sand-eval-runner.cjs')
        if source is not None:
            applied = bytepatch.apply(source, recipe)
            self.assertIn(b'await Promise.allSettled([n.throw(i),r.close()])', applied)
            self.assertIn(b'invocationId:_.invocationId.catch(()=>n.invocationId)', applied)

    def test_runtime_recipe_replaces_the_middle_and_keeps_every_other_byte(self):
        source = self.raw
        edits = [(10, 20, b'HELLO'), (100, 104, b'INS!')]
        target = bytepatch.create_target_from_edits(source, edits) + b'zzTAIL'
        recipe = bytepatch.create_runtime(source, edits, b'zzTAIL')
        self.assertEqual(bytepatch.apply(source, recipe), target)
        self.assertEqual(bytepatch.digest(target), recipe['targetSha256'])
        self.assertEqual(recipe['sourceSha256'], hashlib.sha256(source).hexdigest())
        self.assertEqual([entry['from'] for entry in recipe['replacements']], [[10, 20], [100, 104]])
        for entry in recipe['replacements']:
            self.assertEqual(len(base64.b64decode(recipe['ops'][entry['store']][1])), entry['bytes'])
        # The pieces around every replacement are the original's own bytes.
        output = bytepatch.apply(source, recipe)
        self.assertTrue(output.startswith(source[:10]))
        self.assertEqual(output[15:15 + 80], source[20:100])
        self.assertTrue(output.endswith(source[104:] + b'zzTAIL'))

    def test_runtime_recipe_rejects_unordered_overlapping_or_out_of_range_replacements(self):
        source = self.raw
        edits = [(10, 20, b'HELLO'), (100, 104, b'INS!')]
        recipe = bytepatch.create_runtime(source, edits)
        first, second = recipe['replacements']
        cases = {
            'unordered': {**recipe, 'replacements': [second, first]},
            'overlap': {**recipe, 'replacements': [{**first, 'from': [10, 30]}, second]},
            'out of range': {**recipe, 'replacements': [{**first, 'from': [10, len(source) + 1]}]},
            'store is not an add': {**recipe, 'replacements': [{**first, 'store': 0}]},
            'wrong stored length': {**recipe, 'replacements': [{**first, 'bytes': 3}]},
            'extra key': {**recipe, 'replacements': [{**first, 'name': 'x'}]},
        }
        for name, changed in cases.items():
            with self.subTest(case=name), self.assertRaises(ValueError):
                bytepatch.apply(source, changed)

    def test_runtime_recipe_rejects_operations_that_skip_original_bytes(self):
        source = self.raw
        recipe = bytepatch.create_runtime(source, [(10, 20, b'HELLO')])
        skipped = [list(op) for op in recipe['ops']]
        self.assertEqual(skipped[0], ['copy', 0, 10])
        skipped[0] = ['copy', 5, 5]
        with self.assertRaisesRegex(ValueError, 'reconstruct the original in order'):
            bytepatch.apply(source, {**recipe, 'ops': skipped})
        duplicated = [list(op) for op in recipe['ops']]
        duplicated[0] = ['copy', 0, 20]
        with self.assertRaisesRegex(ValueError, 'reconstruct the original in order'):
            bytepatch.apply(source, {**recipe, 'ops': duplicated})

    def test_a_plan_rebuilds_the_same_recipe_without_the_target_bytes(self):
        source = self.raw
        edits = [(10, 20, b'HELLO'), (100, 104, b'INS!')]
        appended = b'zzTAIL'
        built = bytepatch.create_runtime(source, edits, appended)
        plan = [{'from': [start, end], 'data': base64.b64encode(payload).decode('ascii')} for start, end, payload in edits]
        plan.append({'append': True, 'data': base64.b64encode(appended).decode('ascii')})
        repinned, target = bytepatch.from_plan(source, plan)
        self.assertEqual(target, bytepatch.apply(source, built))
        self.assertEqual(repinned, built)
        self.assertEqual(list(repinned), [key for key in bytepatch.ORDERED if key != 'plan'])
        # A plan whose range left the new original's bounds is refused before any target is made.
        with self.assertRaisesRegex(ValueError, 'outside the original'):
            bytepatch.from_plan(source[:90], plan)
        with self.assertRaisesRegex(ValueError, 'out of order or overlapping'):
            bytepatch.from_plan(source, [{'from': [10, 20], 'data': base64.b64encode(b'HELLO').decode()},
                                          {'from': [15, 30], 'data': base64.b64encode(b'X').decode()}])
        with self.assertRaisesRegex(ValueError, 'already carries an append'):
            bytepatch.from_plan(source, plan, appended)
        with self.assertRaisesRegex(ValueError, 'plan entry'):
            bytepatch.from_plan(source, [{'from': [10, 20], 'bytes': 'AA=='}])

    def test_recipes_without_replacements_keep_the_append_only_behaviour(self):
        recipe = self.recipe
        self.assertNotIn('replacements', recipe)
        self.assertEqual(bytepatch.apply(self.raw, recipe), self.target)
        with self.assertRaisesRegex(ValueError, 'SHA-256 mismatch'):
            bytepatch.apply(self.raw[:-1], recipe)

    def test_manifest_recipes_state_their_replacements_in_order(self):
        recipes_dir = Path(__file__).resolve().parents[1] / 'recipes' / 'host'
        manifest = json.loads((recipes_dir / 'manifest.json').read_text())
        for entry in manifest['files']:
            recipe = bytepatch.load(recipes_dir / entry['patch'])
            starts = [item['from'][0] for item in recipe.get('replacements', [])]
            self.assertEqual(starts, sorted(starts), entry['patch'])

    def test_rejects_legacy_grokbot_and_unknown_bytepatch_schemas(self):
        self.assertEqual(self.recipe['schema'], 'rokbot-bytepatch/v1')
        for unsupported in ('grokbot-bytepatch/v1', 'other-schema/v1'):
            with self.subTest(schema=unsupported), self.assertRaisesRegex(ValueError, 'Unsupported patch schema'):
                bytepatch.apply(self.raw, {**self.recipe, 'schema': unsupported})

    def test_all_manifest_recipes_use_rokbot_schema_without_legacy_grokbot_shims(self):
        recipes_dir = Path(__file__).resolve().parents[1] / 'recipes' / 'host'
        manifest = json.loads((recipes_dir / 'manifest.json').read_text())
        self.assertEqual(manifest['archive']['version'], 'f998b54')
        disk_recipes = sorted(p.name for p in recipes_dir.glob('*.gbp.gz'))
        # One recipe file can serve two manifest targets when both rebuild to the same bytes (a
        # release-reliability module and its recovered-core twin), so compare the file sets.
        manifest_recipes = sorted({entry['patch'] for entry in manifest['files']})
        self.assertEqual(disk_recipes, manifest_recipes)
        forbidden = (b'grokbot-bytepatch', b'/opt/grokbot', b'GROKBOT_RUNTIME_DIR',
                     b'GROKBOT_EXECUTION_URL', b'__grokbotPromptPolicy')
        for entry in manifest['files']:
            recipe = bytepatch.load(recipes_dir / entry['patch'])
            self.assertEqual(recipe['schema'], 'rokbot-bytepatch/v1', entry['patch'])
            additions = b''.join(base64.b64decode(op[1]) for op in recipe['ops'] if op[0] == 'add')
            for token in forbidden:
                self.assertNotIn(token, additions, f'{entry["patch"]} contains {token!r}')

    def test_bot_id_injection_applies_to_the_complete_pinned_harness_target(self):
        source = pinned_host_archive('sand-host/sand-eval-runner.cjs')
        if source is None:
            self.skipTest('set ROKBOT_TEST_HOST_ARCHIVE to run the pinned Host recipe check')
        expected = {
            'sand-eval-library.cjs.gbp.gz': (
                'be9377e136bf0b9c9c07ce66af3cce2a52c3c8b6c08f8b5c51a7e48c301511e8', 32032, ()),
            'release-reliability__sand-eval-library-reliable.cjs.gbp.gz': (
                'a1b0b747028118c527b96df133ba55c9af416e85ca05422a4b0d78487f15cacc', 32032, (31726,)),
        }
        recipes = Path(__file__).resolve().parents[1] / 'recipes' / 'host'
        for name, (digest, lines, positions) in expected.items():
            with self.subTest(recipe=name):
                target = bytepatch.apply(source, bytepatch.load(recipes / name))
                self.assertEqual(bytepatch.digest(target), digest)
                target_lines = target.splitlines()
                self.assertEqual(len(target_lines), lines)
                found = tuple(index + 1 for index, line in enumerate(target_lines)
                              if b'agentId:t.getConversationId(),localMediaKind:t.subagentType' in line)
                self.assertEqual(found, positions)


if __name__ == '__main__':
    unittest.main()
