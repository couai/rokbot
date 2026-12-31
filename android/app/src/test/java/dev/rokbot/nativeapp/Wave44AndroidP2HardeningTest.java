package dev.rokbot.nativeapp;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import android.util.Base64;

import androidx.test.core.app.ApplicationProvider;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.lang.reflect.Field;
import java.net.ProtocolException;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.atomic.AtomicReference;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

@RunWith(RobolectricTestRunner.class)
public class Wave44AndroidP2HardeningTest {

    private Context context;

    @Before
    public void setUp() {
        context = ApplicationProvider.getApplicationContext();
    }

    @After
    public void tearDown() {
        // Ensure no stray interrupted flag leaks across tests
        Thread.interrupted();
    }

    // ---- WebSocket frame helpers ----

    private static void writeServerFrame(
            OutputStream out, boolean fin, int opcode, byte[] payload) throws IOException {
        out.write((fin ? 0x80 : 0x00) | (opcode & 0x0f));
        int len = payload.length;
        if (len <= 125) {
            out.write(len);
        } else if (len <= 65535) {
            out.write(126);
            out.write((len >> 8) & 0xff);
            out.write(len & 0xff);
        } else {
            out.write(127);
            for (int i = 7; i >= 0; i--) {
                out.write((int) (((long) len >> (i * 8)) & 0xffL));
            }
        }
        out.write(payload);
    }

    private static void writeServerFrameHeaderOnly(
            OutputStream out, boolean fin, int opcode, long declaredLen) throws IOException {
        out.write((fin ? 0x80 : 0x00) | (opcode & 0x0f));
        if (declaredLen <= 125) {
            out.write((int) declaredLen);
        } else if (declaredLen <= 65535) {
            out.write(126);
            out.write((int) ((declaredLen >> 8) & 0xff));
            out.write((int) (declaredLen & 0xff));
        } else {
            out.write(127);
            for (int i = 7; i >= 0; i--) {
                out.write((int) ((declaredLen >> (i * 8)) & 0xff));
            }
        }
    }

    private static AudioTrack createStubAudioTrack() {
        return new AudioTrack.Builder()
                .setAudioAttributes(new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                        .build())
                .setAudioFormat(new AudioFormat.Builder()
                        .setSampleRate(VoiceManager.SAMPLE_RATE_HZ)
                        .setEncoding(VoiceManager.AUDIO_FORMAT)
                        .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                        .build())
                .setBufferSizeInBytes(9600)
                .setTransferMode(AudioTrack.MODE_STREAM)
                .build();
    }

    private static void setRunningFlag(VoiceManager vm, boolean value) throws Exception {
        Field f = VoiceManager.class.getDeclaredField("mRunning");
        f.setAccessible(true);
        f.setBoolean(vm, value);
    }

    private static void setListener(VoiceManager vm, VoiceManager.CallListener listener) throws Exception {
        Field f = VoiceManager.class.getDeclaredField("mListener");
        f.setAccessible(true);
        f.set(vm, listener);
    }

    // ---- 1. WebSocketClient.readFrames bounded fragment reassembly ----

    @Test
    public void readFramesRejectsMultiFragmentMessageExceeding16MiBWithProtocolError() throws Exception {
        int eightMiB = 8 * 1024 * 1024;
        ByteArrayOutputStream wire = new ByteArrayOutputStream();
        writeServerFrame(wire, false, 0x1, new byte[eightMiB]);
        writeServerFrame(wire, false, 0x0, new byte[eightMiB]);
        // Header declares 1 more byte (total 16 MiB + 1) with no payload bytes needed to prove pre-allocation check
        writeServerFrameHeaderOnly(wire, true, 0x0, 1L);

        List<String> messages = new ArrayList<>();
        WebSocketClient client = new WebSocketClient("ws://127.0.0.1:1/ws", null, new WebSocketClient.Listener() {
            @Override public void onOpen(String negotiatedProtocol) {}
            @Override public void onTextMessage(String text) { messages.add(text); }
            @Override public void onClosed(int code, String reason) {}
            @Override public void onError(Throwable error) {}
        });

        try {
            client.readFrames(new ByteArrayInputStream(wire.toByteArray()));
            fail("Expected ProtocolException when fragmented message exceeds 16 MiB");
        } catch (ProtocolException expected) {
            assertTrue(
                    "Unexpected protocol error message: " + expected.getMessage(),
                    expected.getMessage() != null && expected.getMessage().contains("too large")
            );
        }
        assertTrue("Oversized fragmented message must never emit onTextMessage", messages.isEmpty());
    }

    @Test
    public void readFramesAcceptsMultiFragmentMessageAtExact16MiBLimitWithInterleavedPing() throws Exception {
        int eightMiB = 8 * 1024 * 1024;
        byte[] part1 = new byte[eightMiB];
        Arrays.fill(part1, (byte) 'a');
        byte[] part2 = new byte[eightMiB];
        Arrays.fill(part2, (byte) 'b');

        ByteArrayOutputStream wire = new ByteArrayOutputStream();
        writeServerFrame(wire, false, 0x1, part1);
        writeServerFrame(wire, true, 0x9, "ping".getBytes(StandardCharsets.UTF_8));
        writeServerFrame(wire, true, 0x0, part2);
        // Close frame so readFrames exits cleanly
        writeServerFrame(wire, true, 0x8, new byte[] { 0x03, (byte) 0xe8 });

        List<String> messages = new ArrayList<>();
        AtomicInteger closedCode = new AtomicInteger(-1);
        WebSocketClient client = new WebSocketClient("ws://127.0.0.1:1/ws", null, new WebSocketClient.Listener() {
            @Override public void onOpen(String negotiatedProtocol) {}
            @Override public void onTextMessage(String text) { messages.add(text); }
            @Override public void onClosed(int code, String reason) { closedCode.set(code); }
            @Override public void onError(Throwable error) { fail("Unexpected error: " + error); }
        });

        client.readFrames(new ByteArrayInputStream(wire.toByteArray()));

        assertEquals(1, messages.size());
        assertEquals(WebSocketClient.MAX_MESSAGE_BYTES, messages.get(0).length());
        assertEquals('a', messages.get(0).charAt(0));
        assertEquals('b', messages.get(0).charAt(WebSocketClient.MAX_MESSAGE_BYTES - 1));
        assertEquals(1000, closedCode.get());
    }

    @Test
    public void readFramesRejectsUnexpectedContinuationFrame() throws Exception {
        ByteArrayOutputStream wire = new ByteArrayOutputStream();
        writeServerFrame(wire, true, 0x0, "orphan".getBytes(StandardCharsets.UTF_8));

        WebSocketClient client = new WebSocketClient("ws://127.0.0.1:1/ws", null, new WebSocketClient.Listener() {
            @Override public void onOpen(String negotiatedProtocol) {}
            @Override public void onTextMessage(String text) { fail("Unexpected text message"); }
            @Override public void onClosed(int code, String reason) {}
            @Override public void onError(Throwable error) {}
        });

        try {
            client.readFrames(new ByteArrayInputStream(wire.toByteArray()));
            fail("Expected ProtocolException for unexpected continuation frame");
        } catch (ProtocolException expected) {
            assertTrue(expected.getMessage().contains("continuation"));
        }
    }

    @Test
    public void connectFailsWithProtocolErrorOnOversizedMultiFragmentMessageOverSocket() throws Exception {
        CountDownLatch errorLatch = new CountDownLatch(1);
        AtomicReference<Throwable> errorRef = new AtomicReference<>();
        AtomicBoolean textReceived = new AtomicBoolean(false);

        try (ServerSocket server = new ServerSocket(0)) {
            Thread serverThread = new Thread(() -> {
                try (Socket s = server.accept()) {
                    BufferedReader reader = new BufferedReader(
                            new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII));
                    String wsKey = null;
                    String line;
                    while ((line = reader.readLine()) != null && !line.isEmpty()) {
                        if (line.toLowerCase().startsWith("sec-websocket-key:")) {
                            wsKey = line.substring(line.indexOf(':') + 1).trim();
                        }
                    }
                    String accept = Base64.encodeToString(
                            MessageDigest.getInstance("SHA-1").digest(
                                    (wsKey + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
                                            .getBytes(StandardCharsets.US_ASCII)),
                            Base64.NO_WRAP);
                    OutputStream out = s.getOutputStream();
                    String resp = "HTTP/1.1 101 Switching Protocols\r\n"
                            + "Upgrade: websocket\r\n"
                            + "Connection: Upgrade\r\n"
                            + "Sec-WebSocket-Accept: " + accept + "\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.US_ASCII));

                    // Send 9 MiB + 9 MiB = 18 MiB (> 16 MiB)
                    int nineMiB = 9 * 1024 * 1024;
                    writeServerFrame(out, false, 0x1, new byte[nineMiB]);
                    writeServerFrame(out, true, 0x0, new byte[nineMiB]);
                    out.flush();
                } catch (Throwable ignored) {}
            }, "test-ws-server");
            serverThread.setDaemon(true);
            serverThread.start();

            WebSocketClient client = new WebSocketClient(
                    "ws://127.0.0.1:" + server.getLocalPort() + "/ws",
                    null,
                    new WebSocketClient.Listener() {
                        @Override public void onOpen(String negotiatedProtocol) {}
                        @Override public void onTextMessage(String text) { textReceived.set(true); }
                        @Override public void onClosed(int code, String reason) {}
                        @Override public void onError(Throwable error) {
                            errorRef.set(error);
                            errorLatch.countDown();
                        }
                    });
            client.connect();

            assertTrue("Expected onError within timeout", errorLatch.await(10, TimeUnit.SECONDS));
            assertNotNull(errorRef.get());
            assertTrue("Expected ProtocolException, got " + errorRef.get(),
                    errorRef.get() instanceof ProtocolException);
            assertFalse("Oversized message must not reach onTextMessage", textReceived.get());
            assertFalse("Client must be closed after protocol error", client.isOpen());
        }
    }

    // ---- 2. VoiceManager.playPcm non-blocking WS reader offload ----

    @Test
    public void playPcmOffloadsAudioWriteAndDoesNotBlockControlFrames() throws Exception {
        CountDownLatch writeEntered = new CountDownLatch(1);
        CountDownLatch releaseWrite = new CountDownLatch(1);
        AtomicReference<String> writerThreadName = new AtomicReference<>();
        List<String> states = Collections.synchronizedList(new ArrayList<>());
        List<String> errors = Collections.synchronizedList(new ArrayList<>());

        VoiceManager vm = new VoiceManager(context) {
            @Override
            void writePlaybackPcm(AudioTrack track, byte[] pcm) {
                writerThreadName.set(Thread.currentThread().getName());
                writeEntered.countDown();
                try {
                    releaseWrite.await(5, TimeUnit.SECONDS);
                } catch (InterruptedException ignored) {}
            }

            @Override
            void flushAudioTrack(AudioTrack track) {
                // No-op in test
            }
        };
        setRunningFlag(vm, true);
        vm.setAudioTrackForTest(createStubAudioTrack());
        setListener(vm, new VoiceManager.CallListener() {
            @Override public void onStateChanged(String state) { states.add(state); }
            @Override public void onUserTranscript(String text) {}
            @Override public void onAssistantDelta(String delta) {}
            @Override public void onAssistantDone(String fullText) {}
            @Override public void onError(String message) { errors.add(message); }
            @Override public void onClosed() {}
        });

        String audioDelta = new JSONObject()
                .put("type", "response.audio.delta")
                .put("item_id", "item-1")
                .put("delta", Base64.encodeToString(new byte[] { 1, 2, 3, 4 }, Base64.NO_WRAP))
                .toString();

        // Must return immediately even though writePlaybackPcm blocks on releaseWrite
        long startNs = System.nanoTime();
        vm.handleServerFrame(audioDelta);
        long elapsedMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - startNs);
        assertTrue("handleServerFrame(response.audio.delta) must be non-blocking, took " + elapsedMs + "ms",
                elapsedMs < 500);

        assertTrue("Playback worker must invoke writePlaybackPcm",
                writeEntered.await(2, TimeUnit.SECONDS));
        assertEquals("rokbot-voice-playback", writerThreadName.get());

        // Control frames (error, speech_started) must process immediately while audio write is blocked
        vm.handleServerFrame(new JSONObject()
                .put("type", "error")
                .put("error", new JSONObject().put("message", "upstream error"))
                .toString());
        vm.handleServerFrame(new JSONObject()
                .put("type", "input_audio_buffer.speech_started")
                .toString());

        assertEquals(Collections.singletonList("upstream error"), errors);
        assertTrue(states.contains("Listening (Speaking...)"));

        releaseWrite.countDown();
        vm.stop();
        assertEquals(0, vm.getPlaybackQueueSizeForTest());
        assertEquals(0, vm.getPlaybackQueuedBytesForTest());
    }

    @Test
    public void playPcmBoundedQueueEvictsOldestOnOverflowWithoutBlocking() throws Exception {
        CountDownLatch firstWriteBlocked = new CountDownLatch(1);
        CountDownLatch releaseFirstWrite = new CountDownLatch(1);
        List<Integer> playedIds = Collections.synchronizedList(new ArrayList<>());
        int totalFrames = VoiceManager.MAX_PLAYBACK_QUEUE_ITEMS + 10;
        CountDownLatch allExpectedPlayed = new CountDownLatch(VoiceManager.MAX_PLAYBACK_QUEUE_ITEMS + 1);

        VoiceManager vm = new VoiceManager(context) {
            @Override
            void writePlaybackPcm(AudioTrack track, byte[] pcm) {
                int id = ((pcm[0] & 0xff) << 8) | (pcm[1] & 0xff);
                playedIds.add(id);
                if (id == 0) {
                    firstWriteBlocked.countDown();
                    try {
                        releaseFirstWrite.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException ignored) {}
                }
                allExpectedPlayed.countDown();
            }
        };
        setRunningFlag(vm, true);
        vm.setAudioTrackForTest(createStubAudioTrack());

        // Frame 0 starts playing and blocks the worker thread
        vm.playPcm(new byte[] { 0, 0, 1, 2 });
        assertTrue(firstWriteBlocked.await(2, TimeUnit.SECONDS));

        // Enqueue totalFrames - 1 additional frames while worker is blocked
        for (int i = 1; i < totalFrames; i++) {
            vm.playPcm(new byte[] { (byte) ((i >> 8) & 0xff), (byte) (i & 0xff), 0, 0 });
        }

        assertEquals(VoiceManager.MAX_PLAYBACK_QUEUE_ITEMS, vm.getPlaybackQueueSizeForTest());
        assertTrue(vm.getPlaybackQueuedBytesForTest() <= VoiceManager.MAX_PLAYBACK_QUEUE_BYTES);

        // Oversized single chunk (> MAX_PLAYBACK_QUEUE_BYTES) must be ignored without evicting valid audio
        vm.playPcm(new byte[VoiceManager.MAX_PLAYBACK_QUEUE_BYTES + 1]);
        assertEquals(VoiceManager.MAX_PLAYBACK_QUEUE_ITEMS, vm.getPlaybackQueueSizeForTest());

        releaseFirstWrite.countDown();
        assertTrue("Queued frames should drain after unblock",
                allExpectedPlayed.await(5, TimeUnit.SECONDS));

        // Oldest 9 frames (1..9) were evicted; frame 0 + newest MAX_PLAYBACK_QUEUE_ITEMS (10..totalFrames-1) played
        assertEquals(Integer.valueOf(0), playedIds.get(0));
        assertEquals(Integer.valueOf(totalFrames - VoiceManager.MAX_PLAYBACK_QUEUE_ITEMS), playedIds.get(1));
        assertEquals(Integer.valueOf(totalFrames - 1), playedIds.get(playedIds.size() - 1));

        vm.stop();
    }

    @Test
    public void playPcmBoundedQueueEvictsOldestOnByteCapOverflow() throws Exception {
        CountDownLatch firstWriteBlocked = new CountDownLatch(1);
        CountDownLatch releaseFirstWrite = new CountDownLatch(1);
        List<Byte> playedTags = Collections.synchronizedList(new ArrayList<>());
        CountDownLatch threePlayed = new CountDownLatch(3);

        VoiceManager vm = new VoiceManager(context) {
            @Override
            void writePlaybackPcm(AudioTrack track, byte[] pcm) {
                playedTags.add(pcm[0]);
                if (pcm[0] == 0) {
                    firstWriteBlocked.countDown();
                    try {
                        releaseFirstWrite.await(5, TimeUnit.SECONDS);
                    } catch (InterruptedException ignored) {}
                }
                threePlayed.countDown();
            }
        };
        setRunningFlag(vm, true);
        vm.setAudioTrackForTest(createStubAudioTrack());

        vm.playPcm(new byte[] { 0 });
        assertTrue(firstWriteBlocked.await(2, TimeUnit.SECONDS));

        int halfMax = VoiceManager.MAX_PLAYBACK_QUEUE_BYTES / 2;
        byte[] chunk1 = new byte[halfMax];
        chunk1[0] = 1;
        byte[] chunk2 = new byte[halfMax];
        chunk2[0] = 2;
        byte[] chunk3 = new byte[halfMax];
        chunk3[0] = 3;

        vm.playPcm(chunk1);
        vm.playPcm(chunk2);
        assertEquals(2, vm.getPlaybackQueueSizeForTest());
        assertEquals(VoiceManager.MAX_PLAYBACK_QUEUE_BYTES, vm.getPlaybackQueuedBytesForTest());

        // Adding chunk3 evicts chunk1 so queued bytes remain <= MAX_PLAYBACK_QUEUE_BYTES
        vm.playPcm(chunk3);
        assertEquals(2, vm.getPlaybackQueueSizeForTest());
        assertEquals(VoiceManager.MAX_PLAYBACK_QUEUE_BYTES, vm.getPlaybackQueuedBytesForTest());

        releaseFirstWrite.countDown();
        assertTrue(threePlayed.await(5, TimeUnit.SECONDS));
        assertEquals(Arrays.asList((byte) 0, (byte) 2, (byte) 3), playedTags);

        vm.stop();
    }

    @Test
    public void flushAndStopClearQueuedAudioAndInterruptBlockedPlaybackPromptly() throws Exception {
        CountDownLatch writeBlocked = new CountDownLatch(1);
        AtomicInteger flushCount = new AtomicInteger(0);
        AtomicBoolean workerInterrupted = new AtomicBoolean(false);
        CountDownLatch workerExited = new CountDownLatch(1);

        VoiceManager vm = new VoiceManager(context) {
            @Override
            void writePlaybackPcm(AudioTrack track, byte[] pcm) {
                writeBlocked.countDown();
                try {
                    Thread.sleep(10_000);
                } catch (InterruptedException e) {
                    workerInterrupted.set(true);
                } finally {
                    workerExited.countDown();
                }
            }

            @Override
            void flushAudioTrack(AudioTrack track) {
                flushCount.incrementAndGet();
            }
        };
        setRunningFlag(vm, true);
        vm.setAudioTrackForTest(createStubAudioTrack());

        vm.playPcm(new byte[64]);
        assertTrue(writeBlocked.await(2, TimeUnit.SECONDS));
        vm.playPcm(new byte[128]);
        vm.playPcm(new byte[256]);
        assertEquals(2, vm.getPlaybackQueueSizeForTest());
        assertEquals(384, vm.getPlaybackQueuedBytesForTest());

        // Barge-in speech_started flushes queued audio immediately
        vm.handleServerFrame(new JSONObject().put("type", "input_audio_buffer.speech_started").toString());
        assertEquals(1, flushCount.get());
        assertEquals(0, vm.getPlaybackQueueSizeForTest());
        assertEquals(0, vm.getPlaybackQueuedBytesForTest());

        // Re-queue while blocked, then stop() must return promptly and interrupt worker
        vm.playPcm(new byte[512]);
        assertEquals(1, vm.getPlaybackQueueSizeForTest());

        long stopStartNs = System.nanoTime();
        vm.stop();
        long stopMs = TimeUnit.NANOSECONDS.toMillis(System.nanoTime() - stopStartNs);
        assertTrue("stop() must return promptly without waiting on blocked audio write, took " + stopMs + "ms",
                stopMs < 1000);
        assertEquals(0, vm.getPlaybackQueueSizeForTest());
        assertEquals(0, vm.getPlaybackQueuedBytesForTest());
        assertTrue("Worker should exit promptly on stop()", workerExited.await(2, TimeUnit.SECONDS));
        assertTrue("Worker should be interrupted on stop()", workerInterrupted.get());
        assertFalse(vm.isPlaybackWorkerAliveForTest());

        // Late playPcm after stop() must be ignored
        vm.playPcm(new byte[64]);
        assertEquals(0, vm.getPlaybackQueueSizeForTest());
        assertFalse(vm.isPlaybackWorkerAliveForTest());
    }
}
