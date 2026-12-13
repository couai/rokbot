import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '../..');
const SRC = path.join(REPO, 'android/companion/src/main/java/dev/rokbot/nativeapp');
const STUBS_SRC = path.join(REPO, 'android/companion/compile-stubs/src/main/java');

function resolveAndroidJar() {
  for (const candidate of [
    process.env.ANDROID_HOME && path.join(process.env.ANDROID_HOME, 'platforms/android-36/android.jar'),
    path.join(os.homedir(), 'Library/Android/sdk/platforms/android-36/android.jar'),
    '/Users/lianqishi/Library/Android/sdk/platforms/android-36/android.jar',
    '/Volumes/ORICO/android/sdk/platforms/android-36/android.jar',
  ]) {
    if (candidate && fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function collectJavaFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...collectJavaFiles(full));
    else if (ent.name.endsWith('.java')) out.push(full);
  }
  return out;
}

test('Android MessageDeleteHelper parses messages safely and matches pressed bubbles cleanly', async () => {
  const androidJar = resolveAndroidJar();
  assert.ok(androidJar, 'android-36 android.jar must be present');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-msg-del-jvm-'));
  try {
    const stubClasses = path.join(tmpDir, 'stub-classes');
    const jsonShimSrc = path.join(tmpDir, 'json-shim-src');
    const jsonShimClasses = path.join(tmpDir, 'json-shim-classes');
    const appClasses = path.join(tmpDir, 'app-classes');
    const testClasses = path.join(tmpDir, 'test-classes');
    fs.mkdirSync(stubClasses, { recursive: true });
    fs.mkdirSync(path.join(jsonShimSrc, 'org/json'), { recursive: true });
    fs.mkdirSync(jsonShimClasses, { recursive: true });
    fs.mkdirSync(appClasses, { recursive: true });
    fs.mkdirSync(testClasses, { recursive: true });

    fs.writeFileSync(path.join(jsonShimSrc, 'org/json/JSONObject.java'), `
package org.json;
import java.util.*;
public class JSONObject {
    public static final Object NULL = new Object();
    final Map<String, Object> map = new LinkedHashMap<>();
    public JSONObject put(String k, Object v) { map.put(k, v); return this; }
    public JSONObject put(String k, long v) { map.put(k, Long.valueOf(v)); return this; }
    public Object opt(String k) { return map.get(k); }
    public boolean isNull(String k) { Object v = map.get(k); return v == null || v == NULL; }
    public String optString(String k, String d) { Object v = map.get(k); if (v == null) return d; return v == NULL ? "null" : String.valueOf(v); }
    public long optLong(String k, long d) { Object v = map.get(k); return v instanceof Number ? ((Number) v).longValue() : d; }
}
`);
    fs.writeFileSync(path.join(jsonShimSrc, 'org/json/JSONArray.java'), `
package org.json;
import java.util.*;
public class JSONArray {
    final List<Object> list = new ArrayList<>();
    public JSONArray() {}
    public int length() { return list.size(); }
    public JSONArray put(Object v) { list.add(v); return this; }
    public JSONObject optJSONObject(int i) { Object v = (i >= 0 && i < list.size()) ? list.get(i) : null; return v instanceof JSONObject ? (JSONObject) v : null; }
}
`);
    cp.execFileSync('javac', [
      '--release', '17', '-encoding', 'UTF-8',
      '-d', jsonShimClasses,
      path.join(jsonShimSrc, 'org/json/JSONObject.java'),
      path.join(jsonShimSrc, 'org/json/JSONArray.java'),
    ]);
    cp.execFileSync('javac', [
      '--release', '17', '-encoding', 'UTF-8',
      '-cp', androidJar,
      '-d', stubClasses,
      ...collectJavaFiles(STUBS_SRC),
    ]);
    cp.execFileSync('javac', [
      '--release', '17', '-encoding', 'UTF-8',
      '-cp', `${stubClasses}:${androidJar}`,
      '-d', appClasses,
      ...collectJavaFiles(path.join(REPO, 'android/companion/src/main/java')),
    ]);

    const harnessJava = path.join(tmpDir, 'VerifyMsgDelete.java');
    fs.writeFileSync(harnessJava, `
package dev.rokbot.nativeapp;
import org.json.JSONArray;
import org.json.JSONObject;
import java.util.List;

public class VerifyMsgDelete {
    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError(msg);
    }
    public static void main(String[] args) throws Exception {
        JSONArray arr = new JSONArray();
        arr.put(new JSONObject().put("id", "e1").put("kind", "message").put("role", "user").put("text", "Hello world").put("timestampMs", 1000L));
        arr.put(new JSONObject().put("id", "e2").put("kind", "send-message").put("role", "assistant").put("text", "Production health checks are green.").put("timestampMs", 2000L));
        arr.put(new JSONObject().put("id", "e3").put("kind", "send-message").put("role", "assistant").put("text", "OK").put("timestampMs", 3000L));
        arr.put(new JSONObject().put("id", "e4").put("kind", "message").put("role", "user").put("text", "OK").put("timestampMs", 4000L));
        arr.put(new JSONObject().put("id", "e5").put("kind", "send-message").put("role", "assistant").put("text", "Attachment").put("senderName", JSONObject.NULL).put("timestampMs", 5000L));

        List<MessageDeleteHelper.MessageEntry> parsed = MessageDeleteHelper.parseMessages(arr);
        check(parsed.size() == 5, "Expected 5 entries");
        check("".equals(parsed.get(4).senderName), "JSONObject.NULL senderName must stay empty string");

        MessageDeleteHelper.MessageEntry exact = MessageDeleteHelper.matchMessageEntry(parsed, "Hello   world");
        check(exact != null && "e1".equals(exact.id), "Whitespace-normalized exact match must hit e1");

        MessageDeleteHelper.MessageEntry ambig = MessageDeleteHelper.matchMessageEntry(parsed, "OK");
        check(ambig == null, "Duplicate 'OK' must return null to fall back cleanly to multi-select");

        MessageDeleteHelper.MessageEntry sub = MessageDeleteHelper.matchMessageEntry(parsed, "Production health checks");
        check(sub != null && "e2".equals(sub.id), "Unique prefix/substring must hit e2");

        // Rich touch-target resolution & pure-media checkbox row assignment (newest-first, like /local/messages/list)
        JSONArray richArr = new JSONArray();
        richArr.put(new JSONObject().put("id", "r5").put("kind", "send-message").put("role", "assistant").put("text", "OK").put("timestampMs", 500L));
        richArr.put(new JSONObject().put("id", "r4").put("kind", "message").put("role", "user").put("text", "Second question").put("timestampMs", 400L));
        richArr.put(new JSONObject().put("id", "r3").put("kind", "user-attachment").put("role", "user").put("text", "[图片]").put("timestampMs", 300L));
        richArr.put(new JSONObject().put("id", "r2").put("kind", "send-message").put("role", "assistant").put("text", "OK").put("timestampMs", 200L));
        richArr.put(new JSONObject().put("id", "r1").put("kind", "message").put("role", "user").put("text", "First question").put("timestampMs", 100L));
        List<MessageDeleteHelper.MessageEntry> richParsed = MessageDeleteHelper.parseMessages(richArr);

        List<MessageDeleteHelper.ChatRowHit> rows = java.util.Arrays.asList(
            new MessageDeleteHelper.ChatRowHit(null, null, null, "First question", false, false),
            new MessageDeleteHelper.ChatRowHit(null, null, null, "OK", true, false),
            new MessageDeleteHelper.ChatRowHit(null, null, null, "", false, true),
            new MessageDeleteHelper.ChatRowHit(null, null, null, "Second question", false, false),
            new MessageDeleteHelper.ChatRowHit(null, null, null, "OK", true, false)
        );
        MessageDeleteHelper.TouchTargetSnapshot snapOk2 = new MessageDeleteHelper.TouchTargetSnapshot(
            "OK", true, false, "Second question", "", rows, 4);
        MessageDeleteHelper.MessageEntry singleOk2 = MessageDeleteHelper.resolveSingleTouchedEntry(richParsed, snapOk2);
        check(singleOk2 != null && "r5".equals(singleOk2.id), "Duplicate OK with Second question above must hit r5 directly");

        MessageDeleteHelper.TouchTargetSnapshot snapOk1 = new MessageDeleteHelper.TouchTargetSnapshot(
            "OK", true, false, "First question", "", rows, 1);
        MessageDeleteHelper.MessageEntry singleOk1 = MessageDeleteHelper.resolveSingleTouchedEntry(richParsed, snapOk1);
        check(singleOk1 != null && "r2".equals(singleOk1.id), "Duplicate OK at row 1 must hit r2 directly");

        MessageDeleteHelper.TouchTargetSnapshot snapMedia = new MessageDeleteHelper.TouchTargetSnapshot(
            "", false, true, "OK", "Second question", rows, 2);
        MessageDeleteHelper.MessageEntry singleMedia = MessageDeleteHelper.resolveSingleTouchedEntry(richParsed, snapMedia);
        check(singleMedia != null && "r3".equals(singleMedia.id), "Pure media touch snapshot must hit r3 ([图片]) directly");

        List<MessageDeleteHelper.MessageEntry> resolvedRows = MessageDeleteHelper.resolveEntriesForVisibleRows(richParsed, rows);
        check(resolvedRows.size() == 5, "Must resolve all 5 visible rows");
        check("r1".equals(resolvedRows.get(0).id), "Row 0 must resolve r1");
        check("r2".equals(resolvedRows.get(1).id), "Row 1 duplicate OK must resolve r2");
        check("r3".equals(resolvedRows.get(2).id), "Row 2 pure media must resolve r3");
        check("r4".equals(resolvedRows.get(3).id), "Row 3 must resolve r4");
        check("r5".equals(resolvedRows.get(4).id), "Row 4 duplicate OK must resolve r5");

        MessageDeleteHelper.TouchTargetSnapshot missingSnap = new MessageDeleteHelper.TouchTargetSnapshot(
            "nonexistent-xyz-999", false, false, "", "", rows, -1);
        check(MessageDeleteHelper.resolveSingleTouchedEntry(richParsed, missingSnap) == null,
            "Unmatched single touch must return null instead of guessing wrong row");

        System.out.println("MSG_DELETE_JVM_OK");
    }
}
`);
    cp.execFileSync('javac', [
      '--release', '17', '-encoding', 'UTF-8',
      '-cp', `${jsonShimClasses}:${appClasses}:${stubClasses}:${androidJar}`,
      '-d', testClasses,
      harnessJava,
    ]);
    const out = cp.execFileSync('java', [
      '-cp', `${jsonShimClasses}:${testClasses}:${appClasses}:${stubClasses}:${androidJar}`,
      'dev.rokbot.nativeapp.VerifyMsgDelete',
    ], { encoding: 'utf8' });
    assert.ok(out.includes('MSG_DELETE_JVM_OK'), out);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Android RokBotBootstrap, HostApiClient, and MessageDeleteSheet wire chat message delete', () => {
  const boot = fs.readFileSync(path.join(SRC, 'RokBotBootstrap.java'), 'utf8');
  const router = fs.readFileSync(path.join(SRC, 'GatewayEndpointRouter.java'), 'utf8');
  const api = fs.readFileSync(path.join(SRC, 'HostApiClient.java'), 'utf8');
  const sheet = fs.readFileSync(path.join(SRC, 'MessageDeleteSheet.java'), 'utf8');
  assert.match(boot, /MessageDeleteSheet\.onReactResumed/);
  assert.match(boot, /MessageDeleteSheet\.pokeBurstWatch/);
  assert.match(boot, /MessageDeleteHelper\.onChatTouchDown/);
  assert.match(boot, /MessageDeleteSheet\.shouldInterceptChatTap/);
  assert.match(boot, /MessageDeleteSheet\.handleBackPressed/);
  assert.match(router, /MessageDeleteHelper\.onGatewayRequest/);
  assert.match(api, /\/local\/messages\/list/);
  assert.match(api, /\/local\/messages\/delete/);
  assert.match(sheet, /HostApiClient\.listMessages/);
  assert.match(sheet, /HostApiClient\.deleteMessages/);
  assert.match(sheet, /msg_delete_sheet_card/);
  assert.match(sheet, /msg_delete_inline_bar/);
  assert.match(sheet, /msg_delete_inline_checkboxes/);
  assert.match(sheet, /msg_delete_top_bar/);
  assert.match(sheet, /msg_delete_confirm_dialog/);
  assert.match(sheet, /CursorIcons16-Regular\.ttf/);
  assert.match(sheet, /showSandConfirmModal/);
  assert.match(sheet, /pokeBurstWatch/);
  assert.match(sheet, /canvas\.clipRect/);
  assert.match(sheet, /scheduleA11yRebuild/);
  const singleMethod = sheet.slice(sheet.indexOf('onDeleteSingleClicked()'), sheet.indexOf('onSelectMultiClicked()'));
  assert.ok(!singleMethod.includes('enterInlineMultiSelect'), 'Single delete must not fall back into multi-select');
  assert.doesNotMatch(sheet, /AlertDialog/);
  assert.doesNotMatch(sheet, /ActionDockDialog|MultiSelectDialog/);

  const helper = fs.readFileSync(path.join(SRC, 'MessageDeleteHelper.java'), 'utf8');
  const maxDepthMatch = helper.match(/MAX_SHEET_SCAN_DEPTH\s*=\s*(\d+)/);
  assert.ok(maxDepthMatch && Number(maxDepthMatch[1]) >= 48, 'MAX_SHEET_SCAN_DEPTH must be >= 48 for RN 1.31.0 view depth');
  const collectScrollMatch = helper.match(/collectScrollViews\([^\)]*\)\s*\{\s*if\s*\([^\n]*depth\s*>\s*(\d+)/);
  assert.ok(collectScrollMatch && Number(collectScrollMatch[1]) >= 48, 'collectScrollViews depth cap must be >= 48 for RN 1.31.0 chat ScrollView');
});
