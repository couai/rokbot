import assert from 'node:assert/strict';
import cp from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const NATIVE_ROOT = path.resolve(__dirname, '..');

test('Issue #299: JVM checks on NetworkInterceptor @bot transcript escaping', () => {
  const sdkRoot = [
    process.env.ANDROID_HOME,
    process.env.ANDROID_SDK_ROOT,
    path.join(os.homedir(), 'Library/Android/sdk'),
    '/Users/lianqishi/Library/Android/sdk',
    '/Volumes/ORICO/android/sdk',
  ].find(d => d && fs.existsSync(path.join(d, 'platforms/android-36/android.jar')));

  const javacBin = ['javac', '/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/javac']
    .find(bin => {
      try { return cp.spawnSync(bin, ['-version']).status === 0; } catch { return false; }
    });
  const javaBin = javacBin && javacBin.endsWith('javac') ? javacBin.slice(0, -1) : 'java';
  assert.ok(sdkRoot && javacBin, 'Android SDK and JDK required for JVM verification');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rokbot-atbot-verify-'));
  try {
    const outClasses = path.join(tmpDir, 'classes');
    fs.mkdirSync(outClasses, { recursive: true });
    const javaFiles = [];
    const walk = dir => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.name.endsWith('.java')) javaFiles.push(full);
      }
    };
    walk(path.join(NATIVE_ROOT, 'companion/compile-stubs/src/main/java'));
    walk(path.join(NATIVE_ROOT, 'companion/src/main/java'));

    const harnessJava = path.join(tmpDir, 'VerifyHarness.java');
    fs.writeFileSync(harnessJava, `
import dev.rokbot.nativeapp.NetworkInterceptor;
import okhttp3.MediaType;
import okhttp3.Protocol;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.ResponseBody;
import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;

public class VerifyHarness {
    private static void check(boolean cond, String msg) {
        if (!cond) throw new AssertionError(msg);
    }

    private static String readBodyUtf8(Response resp) throws IOException {
        return new String(resp.body().bytes(), StandardCharsets.UTF_8);
    }

    private static Response buildJsonResponse(String url, String bodyText, String contentEncoding) {
        Request req = new Request.Builder()
                .url(url)
                .method("POST", null)
                .build();
        Response.Builder builder = new Response.Builder()
                .request(req)
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .header("Content-Type", "application/json")
                .body(ResponseBody.create(
                        MediaType.parse("application/json"),
                        bodyText.getBytes(StandardCharsets.UTF_8)));
        if (contentEncoding != null) {
            builder.header("Content-Encoding", contentEncoding);
        }
        return builder.build();
    }

    public static void main(String[] args) throws Exception {
        String cjk = NetworkInterceptor.escapeBotMentions("你好 @bot 在吗");
        check(cjk.contains("@\\u2060bot"), "CJK surrounding @bot should contain word joiner");
        check("你好 @\\u2060bot 在吗".equals(cjk), "CJK prefix/suffix should be preserved, got: " + cjk);

        check("@\\u2060Bot".equals(NetworkInterceptor.escapeBotMentions("@Bot")), "Mixed-case @Bot should be escaped");
        check("foo@bot".equals(NetworkInterceptor.escapeBotMentions("foo@bot")), "foo@bot must remain unchanged");
        check("@bots".equals(NetworkInterceptor.escapeBotMentions("@bots")), "@bots must remain unchanged");
        check("@bot123".equals(NetworkInterceptor.escapeBotMentions("@bot123")), "@bot123 must remain unchanged");
        check("@everyone".equals(NetworkInterceptor.escapeBotMentions("@everyone")), "@everyone must remain unchanged");
        check("no mention".equals(NetworkInterceptor.escapeBotMentions("no mention")), "no mention must remain unchanged");

        check(NetworkInterceptor.isTranscriptResponsePath("/api/getAgentTranscriptWindow"), "getAgentTranscriptWindow");
        check(NetworkInterceptor.isTranscriptResponsePath("/api/getAgentTranscriptTail"), "getAgentTranscriptTail");
        check(NetworkInterceptor.isTranscriptResponsePath("/api/getAgentTranscript"), "getAgentTranscript");
        check(NetworkInterceptor.isTranscriptResponsePath("/api/openAgentWindowed"), "openAgentWindowed");
        check(!NetworkInterceptor.isTranscriptResponsePath("/api/listAgents"), "listAgents should be false");
        check(!NetworkInterceptor.isTranscriptResponsePath("/api/overview"), "overview should be false");
        check(!NetworkInterceptor.isTranscriptResponsePath(null), "null path should be false");

        String rawJson = "{\\"entries\\":[{\\"text\\":\\"hello @bot world\\"}]}";
        Response transcriptResp = buildJsonResponse(
                "http://127.0.0.1:18080/api/getAgentTranscriptWindow", rawJson, null);
        Response escapedResp = NetworkInterceptor.escapeAtBotTranscriptResponse(
                transcriptResp, "/api/getAgentTranscriptWindow");
        String escapedBody = readBodyUtf8(escapedResp);
        check(escapedBody.contains("@\\u2060bot"), "escaped response body must contain @\\\\u2060bot");
        check("{\\"entries\\":[{\\"text\\":\\"hello @\\u2060bot world\\"}]}".equals(escapedBody),
                "unexpected escaped JSON: " + escapedBody);

        Response nonTranscriptResp = buildJsonResponse(
                "http://127.0.0.1:18080/api/listAgents", rawJson, null);
        Response untouchedResp = NetworkInterceptor.escapeAtBotTranscriptResponse(
                nonTranscriptResp, "/api/listAgents");
        check(untouchedResp == nonTranscriptResp, "non-transcript path must return same Response object");
        String untouchedBody = readBodyUtf8(untouchedResp);
        check(rawJson.equals(untouchedBody), "non-transcript body must stay unchanged");

        // Verify one-shot ResponseBody without @bot remains readable after inspection
        final byte[] noMentionBytes = "{\\"entries\\":[{\\"text\\":\\"hello world\\"}]}".getBytes(StandardCharsets.UTF_8);
        ResponseBody oneShotBody = new ResponseBody() {
            private boolean consumed = false;
            @Override public MediaType contentType() { return MediaType.parse("application/json"); }
            @Override public long contentLength() { return noMentionBytes.length; }
            @Override public byte[] bytes() throws IOException {
                try (InputStream in = byteStream()) {
                    return in.readAllBytes();
                }
            }
            @Override public InputStream byteStream() {
                if (consumed) throw new IllegalStateException("ResponseBody stream already consumed");
                consumed = true;
                return new ByteArrayInputStream(noMentionBytes);
            }
            @Override public String string() throws IOException {
                return new String(bytes(), StandardCharsets.UTF_8);
            }
        };
        Response oneShotResp = new Response.Builder()
                .request(new Request.Builder().url("http://127.0.0.1:18080/api/getAgentTranscriptWindow").method("POST", null).build())
                .protocol(Protocol.HTTP_1_1)
                .code(200)
                .message("OK")
                .header("Content-Type", "application/json")
                .body(oneShotBody)
                .build();
        Response oneShotResult = NetworkInterceptor.escapeAtBotTranscriptResponse(
                oneShotResp, "/api/getAgentTranscriptWindow");
        check("{\\"entries\\":[{\\"text\\":\\"hello world\\"}]}".equals(readBodyUtf8(oneShotResult)),
                "one-shot body without @bot must remain readable and unchanged");

        Response gzipResp = buildJsonResponse(
                "http://127.0.0.1:18080/api/getAgentTranscriptWindow", rawJson, "gzip");
        Response gzipResult = NetworkInterceptor.escapeAtBotTranscriptResponse(
                gzipResp, "/api/getAgentTranscriptWindow");
        check(gzipResult == gzipResp, "gzip-encoded response must pass through untouched");

        System.out.println("ATBOT_JVM_HARNESS_OK");
    }
}
`, 'utf8');

    cp.execFileSync(javacBin, [
      '--release', '17', '-encoding', 'UTF-8',
      '-cp', path.join(sdkRoot, 'platforms/android-36/android.jar'),
      '-d', outClasses,
      ...javaFiles,
      harnessJava,
    ]);
    const out = cp.execFileSync(javaBin, [
      '-cp', `${outClasses}:${path.join(sdkRoot, 'platforms/android-36/android.jar')}`,
      'VerifyHarness',
    ], { encoding: 'utf8' });
    assert.ok(out.includes('ATBOT_JVM_HARNESS_OK'), `Unexpected output: ${out}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
