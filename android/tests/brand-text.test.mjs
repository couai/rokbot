import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const ANDROID_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(ANDROID_ROOT, 'companion/src/main/java/dev/rokbot/nativeapp');
const ANDROID_SDK = [process.env.ANDROID_HOME, path.join(os.homedir(), 'Library/Android/sdk')]
  .find(d => d && fs.existsSync(d));
const ANDROID_JAR = ANDROID_SDK && fs.existsSync(path.join(ANDROID_SDK, 'platforms'))
  ? fs.readdirSync(path.join(ANDROID_SDK, 'platforms')).sort().reverse()
    .map(v => path.join(ANDROID_SDK, 'platforms', v, 'android.jar'))
    .find(f => fs.existsSync(f))
  : null;

test('RokBotAvatarManager guards non-zero app-mark bounds and handles onboarding/launch wordmarks', () => {
  const marks = fs.readFileSync(path.join(SRC, 'RokBotAvatarManager.java'), 'utf8');
  assert.match(marks, /COVER_MARK_TEST_ID = "signed-out-cover-mark"/);
  assert.match(marks, /COVER_COLLAGE_SHAPES/);
  assert.match(marks, /COVER_COLLAGE_COLORS/);
  assert.match(marks, /RokBotAvatarRenderer\.STYLE_ORB/);
  assert.match(marks, /applyCoverOrbMark/);
  assert.match(marks, /WORDMARK_TITLE_TEST_ID = "signed-out-cover-title"/);
  assert.match(marks, /COVER_COPY_TEST_ID = "signed-out-cover-copy"/);
  assert.match(marks, /LAUNCH_WORDMARK_TEST_ID = "launch-wordmark"/);
  assert.match(marks, /isGrokWordmarkSvg/);
  assert.match(marks, /strictAspect/);
  assert.match(marks, /WordmarkDrawable/);
  assert.match(marks, /hasPositiveBounds/);
  assert.match(marks, /hasPositiveVisibleChain/);
  assert.match(marks, /int side = Math\.min\(gw, gh\);/);
  assert.doesNotMatch(marks, /View first = svgs\.get\(0\)/);

  const boot = fs.readFileSync(path.join(SRC, 'RokBotBootstrap.java'), 'utf8');
  assert.match(boot, /RokBotBrandText\.apply\(activity, \(TextView\) view, paired\)/);
});

test('RokBotBrandText.rebrandUiText rewrites Grok Bot, Grok Build, SpaceX, and product-brand Cursor on JVM', {
  skip: !ANDROID_JAR && 'Android SDK android.jar not found',
}, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-android-brand-'));
  try {
    const outDir = path.join(tmp, 'classes');
    fs.mkdirSync(outDir, { recursive: true });
    // Minimal package-private stubs for RokBotBootstrap and RokBotAvatarManager referenced in RokBotBrandText.apply.
    fs.writeFileSync(path.join(tmp, 'RokBotBootstrap.java'),
      'package dev.rokbot.nativeapp; import android.app.Activity; final class RokBotBootstrap { static boolean isReactActivity(Activity a) { return false; } }\n');
    fs.writeFileSync(path.join(tmp, 'RokBotAvatarManager.java'),
      'package dev.rokbot.nativeapp; import android.content.Context; import android.view.View; final class RokBotAvatarManager { static String testIdOf(Context c, View v) { return null; } }\n');
    fs.writeFileSync(path.join(tmp, 'Driver.java'), `
      import dev.rokbot.nativeapp.RokBotBrandText;
      public class Driver {
        public static void main(String[] args) {
          String[] inputs = {
            "By using Grok Bot, you additionally agree to these Terms.",
            "Grok Bot checks every action and asks you when something needs your OK",
            "Linking your Grok Build and SpaceXSI accounts.",
            "Grok Build 和 SpaceXSI 账号已连接",
            "SpaceXAI plan ready",
            "Cursor's device can't reach anything",
            "Cursor needs admin approval",
            "Cursor 团队已连接此工作区",
            "Move cursor to line 10",
            "从 Grok Bot 迁移",
            "Grok Bot.app",
            "RokBot is not affiliated with official Grok Bot"
          };
          for (String s : inputs) {
            System.out.println(RokBotBrandText.rebrandUiText(s));
          }
        }
      }
    `);
    cp.execFileSync('javac', [
      '-cp', ANDROID_JAR,
      '-d', outDir,
      path.join(tmp, 'RokBotBootstrap.java'),
      path.join(tmp, 'RokBotAvatarManager.java'),
      path.join(SRC, 'RokBotBrandText.java'),
      path.join(tmp, 'Driver.java'),
    ], { stdio: 'pipe' });
    const actual = cp.execFileSync('java', ['-cp', `${outDir}:${ANDROID_JAR}`, 'Driver'], { encoding: 'utf8' })
      .trimEnd()
      .split('\n');
    assert.deepEqual(actual, [
      'By using RokBot, you additionally agree to these Terms.',
      'RokBot checks every action and asks you when something needs your OK',
      'Linking your RokBot accounts.',
      'RokBot 账号已连接',
      'RokBot plan ready',
      "RokBot's device can't reach anything",
      'RokBot needs admin approval',
      'RokBot 团队已连接此工作区',
      'Move cursor to line 10',
      '从 Grok Bot 迁移',
      'Grok Bot.app',
      'RokBot is not affiliated with official Grok Bot',
    ]);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
