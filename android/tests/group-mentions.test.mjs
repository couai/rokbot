import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';

import {
  HBC98_OPCODES,
  discoverHbcAnchors,
} from '../patchers/build-hbc-recipe.mjs';
import { walkInstructions } from '../patchers/hbc-bundle.mjs';
import { applyBytepatch } from '../patchers/hermes.mjs';
import { Env, HbcVm } from './hbc-vm.mjs';

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const ANDROID_ROOT = path.resolve(TESTS_DIR, '..');
const REPO_ROOT = path.resolve(ANDROID_ROOT, '..');
const RECIPES_DIR = path.join(ANDROID_ROOT, 'recipes');
const NATIVE_SRC = path.join(ANDROID_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');

const BUNDLES = [
  {
    label: '1.26.0 (3212)',
    xapk: path.join(REPO_ROOT, 'inputs/android/grok-bot-1.26.0.xapk'),
    patch: path.join(RECIPES_DIR, 'gateway-template.hbc.gbp.gz'),
    expectedBodyLengthOffset: 38331220,
  },
  {
    label: '1.27.0 (3283)',
    xapk: path.join(REPO_ROOT, 'inputs/android/grok-bot-1.27.0.xapk'),
    patch: path.join(RECIPES_DIR, 'gateway-template-3283.hbc.gbp.gz'),
    expectedBodyLengthOffset: 42023920,
  },
  {
    label: '1.31.0 (3590)',
    xapk: path.join(REPO_ROOT, 'inputs/android/grok-bot-1.31.0.xapk'),
    patch: path.join(RECIPES_DIR, 'gateway-template-3590.hbc.gbp.gz'),
    expectedBodyLengthOffset: 49294128,
  },
];

function extractAndroidBundleFromXapk(xapkPath) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-gm-test-'));
  try {
    const baseApk = path.join(tmpDir, 'ai.x.grok.bot.apk');
    cp.execFileSync('unzip', ['-qq', '-j', xapkPath, 'ai.x.grok.bot.apk', '-d', tmpDir]);
    const hbcBuf = cp.execFileSync('unzip', ['-p', baseApk, 'assets/index.android.bundle'], {
      maxBuffer: 128 * 1024 * 1024,
    });
    return hbcBuf;
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

for (const spec of BUNDLES) {
  test(`group mentions, roster capture, LinkifiedText gate & native MentionMenu preserved (${spec.label})`, () => {
    assert.ok(fs.existsSync(spec.xapk), `Missing input XAPK: ${spec.xapk}`);
    const origBuf = extractAndroidBundleFromXapk(spec.xapk);
    const patchObj = JSON.parse(zlib.gunzipSync(fs.readFileSync(spec.patch)).toString('utf8'));
    const gatewayBuf = applyBytepatch(origBuf, patchObj);

    const { hbc, anchors } = discoverHbcAnchors(origBuf);
    const metaPath = spec.patch.replace(/\.hbc\.gbp\.gz$/, '.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    assert.equal(meta.bodyLengthOffset, spec.expectedBodyLengthOffset);

    // 1. LinkifiedText mention gate (JmpFalse) is NOP'd to Mov r0, r0
    const jmp = anchors.linkifiedTextMentionGateJump;
    if (jmp.insnLength === 3) {
      assert.deepEqual(
        [...gatewayBuf.subarray(jmp.abs, jmp.abs + 3)],
        [HBC98_OPCODES.Mov, 0, 0]
      );
    } else {
      assert.deepEqual(
        [...gatewayBuf.subarray(jmp.abs, jmp.abs + 6)],
        [HBC98_OPCODES.Mov, 0, 0, HBC98_OPCODES.Mov, 0, 0]
      );
    }

    // 2. Native MentionMenu bytecode & header are preserved verbatim from origBuf
    assert.ok(
      gatewayBuf
        .subarray(anchors.mentionMenu.offset, anchors.mentionMenu.offset + anchors.mentionMenu.bytecodeSize)
        .equals(origBuf.subarray(anchors.mentionMenu.offset, anchors.mentionMenu.offset + anchors.mentionMenu.bytecodeSize)),
      'MentionMenu bytecode must remain unmodified so native @ popup works'
    );
    if (anchors.mentionMenu.overflow) {
      assert.ok(
        gatewayBuf
          .subarray(anchors.mentionMenu.largeOff + 20, anchors.mentionMenu.largeOff + 28)
          .equals(origBuf.subarray(anchors.mentionMenu.largeOff + 20, anchors.mentionMenu.largeOff + 28)),
        'MentionMenu LargeFuncHeader must remain unmodified'
      );
    }

    // 3. Run patched bytecode inside HbcVm
    const vmGlobal = { Array, String };
    const vm = new HbcVm(gatewayBuf, { global: vmGlobal, maxSteps: 200000 });

    // useRosterLookup captures non-empty roster Map onto globalThis.roster
    const rosterMap = new Map([
      ['b1', { id: 'b1', name: '建站工', isGroup: false }],
      ['b2', { id: 'b2', name: '建站', isGroup: false }],
      ['b3', { id: 'b3', name: '选题雷达', isGroup: false }],
      ['b4', { id: 'b4', name: 'ikun 总管', isGroup: false }],
      ['g1', { id: 'g1', name: '赚米军团', isGroup: true }],
    ]);
    const makeRosterEnv = map => {
      const e = new Env(null, Math.max(anchors.useRosterLookup.reactEnvSlot, anchors.useRosterLookup.ctxEnvSlot) + 1);
      e.slots[anchors.useRosterLookup.reactEnvSlot] = { useContext: ctx => ctx.value };
      e.slots[anchors.useRosterLookup.ctxEnvSlot] = { value: map };
      return e;
    };

    const captured = vm.run(anchors.useRosterLookup.index, makeRosterEnv(rosterMap), undefined, []);
    assert.equal(captured, rosterMap);
    assert.equal(vmGlobal.roster, rosterMap);

    // A subsequent empty Map must not clobber the populated roster Map
    const emptyMap = new Map();
    const emptyRet = vm.run(anchors.useRosterLookup.index, makeRosterEnv(emptyMap), undefined, []);
    assert.equal(emptyRet, emptyMap);
    assert.equal(vmGlobal.roster, rosterMap);

    // AgentMentions.splitPlain assertions
    const split = text => vm.run(anchors.agentMentionsSplitPlain.index, null, undefined, [text]);

    // CJK mentions + longest-prefix disambiguation ("建站工" beats "建站")
    assert.deepEqual(split('网页版和命令行版都能跑。@建站工 命令是node gate.js'), [
      { kind: 'plain', text: '网页版和命令行版都能跑。' },
      { kind: 'mention', text: '@建站工', label: '建站工' },
      { kind: 'plain', text: ' 命令是node gate.js' },
    ]);
    assert.deepEqual(split('@选题雷达 交出选题'), [
      { kind: 'mention', text: '@选题雷达', label: '选题雷达' },
      { kind: 'plain', text: ' 交出选题' },
    ]);

    // Multi-word mentions (spaces inside bot name)
    assert.deepEqual(split('请 @ikun 总管 看一下'), [
      { kind: 'plain', text: '请 ' },
      { kind: 'mention', text: '@ikun 总管', label: 'ikun 总管' },
      { kind: 'plain', text: ' 看一下' },
    ]);

    // Case-insensitive @everyone / @all
    assert.deepEqual(split('Hi @Everyone and @ALL!'), [
      { kind: 'plain', text: 'Hi ' },
      { kind: 'mention', text: '@Everyone', label: 'Everyone' },
      { kind: 'plain', text: ' and ' },
      { kind: 'mention', text: '@ALL', label: 'ALL' },
      { kind: 'plain', text: '!' },
    ]);

    // Group agent name (isGroup: true) is NOT matched as a mentionable bot
    assert.deepEqual(split('欢迎来到 @赚米军团 聊天'), [
      { kind: 'plain', text: '欢迎来到 @赚米军团 聊天' },
    ]);

    // Emails must stay plain text (alnum before '@')
    assert.deepEqual(split('email foo@bar.com or test@all please'), [
      { kind: 'plain', text: 'email foo@bar.com or test@all please' },
    ]);

    // Fast path for empty / plain strings & ASCII fallback
    assert.deepEqual(split(''), []);
    assert.deepEqual(split('plain text'), [{ kind: 'plain', text: 'plain text' }]);
    assert.deepEqual(split('ask @GrokBot now'), [
      { kind: 'plain', text: 'ask ' },
      { kind: 'mention', text: '@GrokBot', label: 'GrokBot' },
      { kind: 'plain', text: ' now' },
    ]);

    // 3. ?anon_0_setGroupMembers routes to gateway.setGroupMembers(id, memberAgentIds) instead of identity.setGrokBotRoomMembers
    const sgm = anchors.setGroupMembersPatch;
    const sgmOps = [];
    walkInstructions(gatewayBuf, sgm.offset, sgm.bytecodeSize, (rel, insSpec, ops) => {
      if (rel >= sgm.abs - sgm.offset && rel < (sgm.abs - sgm.offset) + sgm.span) {
        sgmOps.push({ name: insSpec.name, ops });
      }
    });
    assert.equal(sgmOps[0].name, 'GetById');
    assert.equal(hbc.strings[sgmOps[0].ops[3]], 'gateway');
    assert.equal(sgmOps[1].name, 'GetById');
    assert.equal(hbc.strings[sgmOps[1].ops[3]], 'setGroupMembers');
    assert.equal(sgmOps[2].name, 'Call3');

    // 4. ProfileIndexRows renders NotificationsToggle for groups (and delegates bots to BotIndexRows)
    const pirEnv = new Env(null, Math.max(
      anchors.pirJsxEnvSlot,
      anchors.pirProfileIndexEnvSlot,
      anchors.pirBotIndexRowsEnvSlot,
      anchors.pirIndexSectionsEnvSlot,
      anchors.pirNotificationsToggleEnvSlot
    ) + 1);
    pirEnv.slots[anchors.pirJsxEnvSlot] = { jsx: (type, props) => ({ type, props }) };
    pirEnv.slots[anchors.pirProfileIndexEnvSlot] = { ProfileIndex: { sections: ({ subject }) => [`sections:${subject.kind}`] } };
    pirEnv.slots[anchors.pirBotIndexRowsEnvSlot] = 'BotIndexRowsComponent';
    pirEnv.slots[anchors.pirIndexSectionsEnvSlot] = 'IndexSectionsComponent';
    pirEnv.slots[anchors.pirNotificationsToggleEnvSlot] = { NotificationsToggle: 'NotificationsToggleComponent' };

    const groupAgent = { id: 'grp-1', isGroup: true, notifyOnUpdatesEnabled: true };
    const groupSubject = { kind: 'group', isOwner: true };
    const groupTree = vm.run(anchors.profileIndexRows.index, pirEnv, undefined, [{ agent: groupAgent, subject: groupSubject }]);
    assert.equal(groupTree.type, 'IndexSectionsComponent');
    assert.deepEqual(groupTree.props.sections, ['sections:group']);
    assert.equal(groupTree.props.agent, groupAgent);
    assert.equal(groupTree.props.subject, groupSubject);
    assert.equal(groupTree.props.children.type, 'NotificationsToggleComponent');
    assert.equal(groupTree.props.children.props.agent, groupAgent);

    const botAgent = { id: 'bot-1', isGroup: false };
    const botSubject = { kind: 'bot', isOwner: true };
    const botTree = vm.run(anchors.profileIndexRows.index, pirEnv, undefined, [{ agent: botAgent, subject: botSubject }]);
    assert.equal(botTree.type, 'BotIndexRowsComponent');
    assert.equal(botTree.props.agent, botAgent);
    assert.equal(botTree.props.subject, botSubject);
  });
}

test('RokBotAvatarShapes defines pebble/squircle paths and deterministic GrokBotIdentity hash math', () => {
  const shapesJava = fs.readFileSync(path.join(NATIVE_SRC, 'RokBotAvatarShapes.java'), 'utf8');
  assert.ok(shapesJava.includes('"pebble"'));
  assert.ok(shapesJava.includes('"squircle"'));
  assert.ok(shapesJava.includes('DEALT_SHAPES'));
  assert.ok(shapesJava.includes('GROK_BOT_HUES'));
  assert.ok(shapesJava.includes('defaultShapeForId'));
  assert.ok(shapesJava.includes('defaultColorForId'));
  assert.ok(shapesJava.includes('2166136261') && shapesJava.includes('16777619'));
  assert.ok(shapesJava.includes('73244475') && shapesJava.includes('3266489909') && shapesJava.includes('1831565813'));
});
