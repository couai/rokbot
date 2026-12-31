package dev.rokbot.nativeapp;

import android.content.Context;
import android.content.SharedPreferences;
import android.media.AudioFormat;
import android.media.AudioRecord;

import androidx.test.core.app.ApplicationProvider;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.IOException;
import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

@RunWith(RobolectricTestRunner.class)
public class SecurityHardeningJavaTest {

    private Context context;

    @Before
    public void setUp() throws Exception {
        context = ApplicationProvider.getApplicationContext();
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit();
        resetCachedToken();
        TailcatManager.get().clearFallback();
    }

    @After
    public void tearDown() throws Exception {
        Storage.clearCredentials(context);
        resetCachedToken();
        TailcatManager.get().clearFallback();
    }

    private void seedPairedCredentials(String gatewayUrl, String token) throws Exception {
        SharedPreferences prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE);
        String fakeCipher = "test-cipher-" + token;
        prefs.edit()
                .putString("token", fakeCipher)
                .putString("gatewayUrl", gatewayUrl)
                .putString("deviceId", "dev-test-1")
                .putBoolean("tailcatEnabled", false)
                .putBoolean("preferTailcat", false)
                .remove("tailcatLink")
                .remove("reportedGatewayUrl")
                .commit();
        Field cipherField = Storage.class.getDeclaredField("sCachedTokenCiphertext");
        cipherField.setAccessible(true);
        cipherField.set(null, fakeCipher);
        Field plainField = Storage.class.getDeclaredField("sCachedTokenPlaintext");
        plainField.setAccessible(true);
        plainField.set(null, token);
    }

    private static void resetCachedToken() throws Exception {
        Field cipherField = Storage.class.getDeclaredField("sCachedTokenCiphertext");
        cipherField.setAccessible(true);
        cipherField.set(null, null);
        Field plainField = Storage.class.getDeclaredField("sCachedTokenPlaintext");
        plainField.setAccessible(true);
        plainField.set(null, null);
    }

    @Test
    public void updateManagerNeverSendsBearerToExternalFallbackFeed() throws Exception {
        MockWebServer hostServer = new MockWebServer();
        MockWebServer extServer = new MockWebServer();
        hostServer.start();
        extServer.start();
        try {
            String hostBase = hostServer.url("").toString().replaceAll("/+$", "");
            String extFeedUrl = extServer.url("/android.json").toString();
            seedPairedCredentials(hostBase, "secret-host-token");

            hostServer.enqueue(new MockResponse().setResponseCode(404));
            extServer.enqueue(new MockResponse().setResponseCode(200).setBody("{\"ok\":true}"));

            byte[] bytes = UpdateManager.fetchBytesWithHostFallback(
                    context, hostBase + "/local/updates/android.json", 64 * 1024, extFeedUrl);
            assertEquals("{\"ok\":true}", new String(bytes, StandardCharsets.UTF_8));

            RecordedRequest hostReq = hostServer.takeRequest();
            assertEquals("Bearer secret-host-token", hostReq.getHeader("Authorization"));

            RecordedRequest extReq = extServer.takeRequest();
            assertNull("External fallback must never receive Host Bearer token", extReq.getHeader("Authorization"));
        } finally {
            hostServer.shutdown();
            extServer.shutdown();
        }
    }

    @Test
    public void updateManagerNeverSendsBearerToExternalFallbackDownload() throws Exception {
        MockWebServer hostServer = new MockWebServer();
        MockWebServer extServer = new MockWebServer();
        hostServer.start();
        extServer.start();
        File outFile = File.createTempFile("upd-ext-", ".apk", context.getCacheDir());
        outFile.delete();
        try {
            String hostBase = hostServer.url("").toString().replaceAll("/+$", "");
            String extApkUrl = extServer.url("/local/updates/files/app.apk").toString();
            seedPairedCredentials(hostBase, "secret-host-token");

            hostServer.enqueue(new MockResponse().setResponseCode(500));
            hostServer.enqueue(new MockResponse().setResponseCode(500));
            hostServer.enqueue(new MockResponse().setResponseCode(500));
            extServer.enqueue(new MockResponse().setResponseCode(200).setBody("apk-payload"));

            UpdateManager.downloadToFileWithHostFallback(
                    context,
                    hostBase + "/local/updates/files/app.apk",
                    "apk-payload".length(),
                    outFile,
                    null,
                    extApkUrl);

            RecordedRequest hostReq = hostServer.takeRequest();
            assertEquals("Bearer secret-host-token", hostReq.getHeader("Authorization"));

            RecordedRequest extReq = extServer.takeRequest();
            assertNull("External fallback download must never receive Host Bearer token", extReq.getHeader("Authorization"));
        } finally {
            outFile.delete();
            hostServer.shutdown();
            extServer.shutdown();
        }
    }

    @Test
    public void updateManagerStripsBearerAcrossOriginRedirectAndKeepsSameOrigin() throws Exception {
        MockWebServer originA = new MockWebServer();
        MockWebServer originB = new MockWebServer();
        originA.start();
        originB.start();
        try {
            // Same-origin redirect keeps Bearer token
            originA.enqueue(new MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", "/step2"));
            originA.enqueue(new MockResponse()
                    .setResponseCode(200)
                    .setBody("same-origin-ok"));

            byte[] sameRes = UpdateManager.fetchBytesDirect(
                    originA.url("/step1").toString(), "host-bearer-123", 4096);
            assertEquals("same-origin-ok", new String(sameRes, StandardCharsets.UTF_8));
            assertEquals("Bearer host-bearer-123", originA.takeRequest().getHeader("Authorization"));
            assertEquals("Bearer host-bearer-123", originA.takeRequest().getHeader("Authorization"));

            // Cross-origin redirect strips Bearer token
            originA.enqueue(new MockResponse()
                    .setResponseCode(302)
                    .addHeader("Location", originB.url("/cdn-asset").toString()));
            originB.enqueue(new MockResponse()
                    .setResponseCode(200)
                    .setBody("cross-origin-ok"));

            byte[] crossRes = UpdateManager.fetchBytesDirect(
                    originA.url("/redirect-out").toString(), "host-bearer-123", 4096);
            assertEquals("cross-origin-ok", new String(crossRes, StandardCharsets.UTF_8));
            assertEquals("Bearer host-bearer-123", originA.takeRequest().getHeader("Authorization"));
            assertNull("Cross-origin redirect must strip Authorization", originB.takeRequest().getHeader("Authorization"));
        } finally {
            originA.shutdown();
            originB.shutdown();
        }
    }

    @Test
    public void updateManagerEnforcesMaxRedirectHops() throws Exception {
        MockWebServer server = new MockWebServer();
        server.start();
        try {
            for (int i = 0; i < 8; i++) {
                server.enqueue(new MockResponse()
                        .setResponseCode(302)
                        .addHeader("Location", "/loop-" + (i + 1)));
            }
            try {
                UpdateManager.fetchBytesDirect(server.url("/loop-0").toString(), null, 4096);
                fail("Expected too many redirects exception");
            } catch (UpdateManager.HttpStatusException expected) {
                assertEquals(302, expected.status);
            }
        } finally {
            server.shutdown();
        }
    }

    @Test
    public void pluginWorkbenchActivitySanitizesFileNamesAndEnforcesDirContainment() throws Exception {
        assertEquals("passwd", PluginWorkbenchActivity.sanitizeDownloadFileName("../../etc/passwd"));
        assertEquals("secret.txt", PluginWorkbenchActivity.sanitizeDownloadFileName("..\\..\\secret.txt"));
        assertEquals("a_b_c_d.txt", PluginWorkbenchActivity.sanitizeDownloadFileName("a:b*c?d.txt"));
        assertTrue(PluginWorkbenchActivity.sanitizeDownloadFileName("..").startsWith("download-"));
        assertTrue(PluginWorkbenchActivity.sanitizeDownloadFileName("...").startsWith("download-"));
        assertEquals(140, PluginWorkbenchActivity.sanitizeDownloadFileName("a".repeat(200)).length());

        File downloadsDir = new File(context.getCacheDir(), "wb-downloads");
        downloadsDir.mkdirs();
        File safeTarget = PluginWorkbenchActivity.resolveSafeDownloadTarget(downloadsDir, "../../etc/passwd");
        assertTrue(safeTarget.getCanonicalPath().startsWith(downloadsDir.getCanonicalPath() + File.separator));
        assertEquals("passwd", safeTarget.getName());
    }

    @Test
    public void pluginWorkbenchActivityCopyBoundedStreamsAndCapsBytes() throws Exception {
        byte[] within = "hello-world".getBytes(StandardCharsets.UTF_8);
        ByteArrayOutputStream outOk = new ByteArrayOutputStream();
        long copied = PluginWorkbenchActivity.copyBounded(new ByteArrayInputStream(within), outOk, within.length);
        assertEquals(within.length, copied);
        assertEquals("hello-world", outOk.toString("UTF-8"));

        byte[] oversized = new byte[256];
        ByteArrayOutputStream outFail = new ByteArrayOutputStream();
        try {
            PluginWorkbenchActivity.copyBounded(new ByteArrayInputStream(oversized), outFail, 100L);
            fail("Expected size limit IOException");
        } catch (IOException expected) {
            assertTrue(expected.getMessage().contains("size limit"));
        }
    }

    @Test
    public void voiceManagerGuardsStartCallAgainstConcurrentHangUpAndWebSocketFailure() {
        AtomicBoolean audioInitCalled = new AtomicBoolean(false);
        AtomicBoolean wsConnectCalled = new AtomicBoolean(false);
        AtomicBoolean stopCalled = new AtomicBoolean(false);
        AtomicReference<String> errorMsg = new AtomicReference<>();

        String validSecret = "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE";

        // Case 1: hangUp() during allocateVoiceSession prevents initAudioCapture and connect
        VoiceManager vmSync1 = new VoiceManager(context) {
            @Override
            JSONObject allocateVoiceSession(String agentId) throws Exception {
                hangUp();
                return new JSONObject()
                        .put("clientSecret", validSecret)
                        .put("model", "grok-voice")
                        .put("websocketUrl", "wss://example.com/local/voice/realtime");
            }

            @Override
            public synchronized boolean initAudioCapture() {
                audioInitCalled.set(true);
                return true;
            }

            @Override
            void connectWebSocketClient(WebSocketClient socket) {
                wsConnectCalled.set(true);
            }
        };
        setRunningFlag(vmSync1, true);
        vmSync1.runStartCall("agent-1");
        assertFalse(vmSync1.isRunning());
        assertFalse("initAudioCapture must not run after hangUp", audioInitCalled.get());
        assertFalse("connectWebSocketClient must not run after hangUp", wsConnectCalled.get());

        // Case 2: connectWebSocketClient failure after initAudioCapture calls stop()
        stopCalled.set(false);
        VoiceManager vmSync2 = new VoiceManager(context) {
            @Override
            JSONObject allocateVoiceSession(String agentId) throws Exception {
                return new JSONObject()
                        .put("clientSecret", validSecret)
                        .put("model", "grok-voice")
                        .put("websocketUrl", "wss://example.com/local/voice/realtime");
            }

            @Override
            public synchronized boolean initAudioCapture() {
                return true;
            }

            @Override
            WebSocketClient createWebSocketClient(String wsUrl, String subprotocol, String origin, WebSocketClient.Listener listener) {
                return new WebSocketClient("ws://127.0.0.1:1/ws", subprotocol, origin, listener);
            }

            @Override
            void connectWebSocketClient(WebSocketClient socket) {
                throw new IllegalStateException("ws connect boom");
            }

            @Override
            public synchronized void stop() {
                stopCalled.set(true);
                super.stop();
            }
        };
        setListener(vmSync2, new VoiceManager.CallListener() {
            @Override public void onStateChanged(String state) {}
            @Override public void onUserTranscript(String text) {}
            @Override public void onAssistantDelta(String delta) {}
            @Override public void onAssistantDone(String fullText) {}
            @Override public void onError(String message) { errorMsg.set(message); }
            @Override public void onClosed() {}
        });
        setRunningFlag(vmSync2, true);
        vmSync2.runStartCall("agent-1");
        assertTrue("stop() must be called when WebSocket setup fails after initAudioCapture", stopCalled.get());
        assertFalse(vmSync2.isRunning());
        assertEquals("ws connect boom", errorMsg.get());
    }

    @Test
    public void dictationRecorderReleasesAudioRecordOnFailureAndCapsPcmBytes() {
        AtomicBoolean released = new AtomicBoolean(false);
        VoiceManager.DictationRecorder failingRecorder = new VoiceManager.DictationRecorder() {
            @Override
            AudioRecord createAudioRecord(int minBuf) {
                return new AudioRecord(
                        android.media.MediaRecorder.AudioSource.MIC,
                        16000,
                        AudioFormat.CHANNEL_IN_MONO,
                        AudioFormat.ENCODING_PCM_16BIT,
                        3200
                ) {
                    @Override
                    public int getState() {
                        return AudioRecord.STATE_UNINITIALIZED;
                    }

                    @Override
                    public void release() {
                        released.set(true);
                    }
                };
            }
        };
        assertFalse(failingRecorder.start());
        assertTrue("Uninitialized AudioRecord must be released", released.get());
        assertNull("mRec must be cleared on failure", failingRecorder.getRecorderForTest());

        // Enforce MAX_DICTATION_PCM_BYTES cap
        VoiceManager.DictationRecorder bounded = new VoiceManager.DictationRecorder();
        byte[] bigChunk = new byte[1024 * 1024];
        int totalWritten = 0;
        for (int i = 0; i < 10; i++) {
            totalWritten += bounded.appendPcmBounded(bigChunk, 0, bigChunk.length);
        }
        assertEquals(VoiceManager.DictationRecorder.MAX_DICTATION_PCM_BYTES, totalWritten);
        assertEquals(VoiceManager.DictationRecorder.MAX_DICTATION_PCM_BYTES, bounded.getPcmSizeForTest());
        assertEquals(0, bounded.appendPcmBounded(new byte[16], 0, 16));
    }

    private static void setRunningFlag(VoiceManager vm, boolean value) {
        try {
            Field f = VoiceManager.class.getDeclaredField("mRunning");
            f.setAccessible(true);
            f.setBoolean(vm, value);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }

    private static void setListener(VoiceManager vm, VoiceManager.CallListener listener) {
        try {
            Field f = VoiceManager.class.getDeclaredField("mListener");
            f.setAccessible(true);
            f.set(vm, listener);
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
    }
}
