from __future__ import annotations

import base64
import inspect
import json
import unittest
from pathlib import Path

from ios.release import bytepatch
from ios.tools.build_ios_126_recipe import (
    EXPECTED_GATEWAY_SHA256_WITH_AVATAR_MOTION,
    apply_profile_index_rows_group_notifications,
    assert_profile_index_rows_notifications,
)
from ios.tools.build_ios_127_recipe import (
    apply_profile_index_rows_group_notifications as apply_127,
    assert_profile_index_rows_notifications as assert_127,
    build_gateway as build_gateway_127,
)
from ios.tools.hbc98.opcodes import OpcodeSet

REPO_ROOT = Path(__file__).resolve().parents[4]
RECIPES_126_DIR = REPO_ROOT / 'ios' / 'recipes' / 'ios' / '1.26.0'
PROFILE_INDEX_ROWS_126_OFFSET = 35343024
PROFILE_INDEX_ROWS_126_SIZE = 164
OPCODES = OpcodeSet.load_default()


def _extract_target_slice(recipe: dict[str, object], start: int, length: int) -> bytes:
    target_offset = 0
    for op in recipe['ops']:  # type: ignore[index]
        if op[0] == 'copy':
            target_offset += op[2]
            continue
        raw = base64.b64decode(op[1], validate=True)
        if target_offset <= start and start + length <= target_offset + len(raw):
            rel = start - target_offset
            return raw[rel:rel + length]
        target_offset += len(raw)
    raise AssertionError(f'Missing contiguous ADD bytes for [{start}, {start + length})')


class GroupNotificationsRecipeTests(unittest.TestCase):
    def test_126_committed_recipe_renders_notifications_toggle_for_groups(self) -> None:
        gateway_recipe = bytepatch.load(RECIPES_126_DIR / 'gateway-template.hbc.gbp.gz')
        metadata_recipe = bytepatch.load(RECIPES_126_DIR / 'gateway-template.json.gbp.gz')
        self.assertEqual(gateway_recipe['targetSha256'], EXPECTED_GATEWAY_SHA256_WITH_AVATAR_MOTION)
        self.assertEqual(len(metadata_recipe['ops']), 1)
        metadata = json.loads(base64.b64decode(metadata_recipe['ops'][0][1], validate=True))
        self.assertEqual(metadata['templateSha256'], EXPECTED_GATEWAY_SHA256_WITH_AVATAR_MOTION)

        body = _extract_target_slice(
            gateway_recipe,
            PROFILE_INDEX_ROWS_126_OFFSET,
            PROFILE_INDEX_ROWS_126_SIZE,
        )
        insns = OPCODES.decode(body, 0, len(body))
        names = [ins.name for ins in insns]
        self.assertEqual(insns[0].name, 'LoadConstUndefined')
        self.assertEqual(insns[0].operands, (0,))
        self.assertIn('JStrictEqualLong', names)
        # Non-group branch calls BotIndexRows (env 51); group branch renders
        # ProfileIndex.sections (env 4) + NotificationsToggle (env 29) inside IndexSections (env 49).
        env_slots = [ins.operands[2] for ins in insns if ins.name == 'LoadFromEnvironment']
        self.assertEqual(env_slots, [30, 51, 4, 29, 49])
        str_ids = {
            ins.operands[-1]
            for ins in insns
            if ins.name in ('LoadConstString', 'GetById', 'DefineOwnById')
        }
        self.assertTrue({74, 92, 183, 188, 14234, 14477, 43090, 43830, 57601}.issubset(str_ids))
        self.assertEqual(names.count('Call3'), 3)

    def test_127_builder_wires_group_notifications_rewriter(self) -> None:
        self.assertIs(apply_127, apply_profile_index_rows_group_notifications)
        self.assertIs(assert_127, assert_profile_index_rows_notifications)
        source = inspect.getsource(build_gateway_127)
        self.assertIn('apply_profile_index_rows_group_notifications(stock, replacements)', source)
        self.assertIn('assert_profile_index_rows_notifications(target,', source)


if __name__ == '__main__':
    unittest.main()
