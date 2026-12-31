package dev.rokbot.nativeapp;

import android.content.Context;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.media.audiofx.AcousticEchoCanceler;
import android.media.audiofx.NoiseSuppressor;
import android.util.Base64;
import org.json.JSONObject;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.util.ArrayDeque;

public class VoiceManager {
    public static final int SAMPLE_RATE_HZ = 24000;
    public static final int CHANNEL_CONFIG = AudioFormat.CHANNEL_IN_MONO;
    public static final int AUDIO_FORMAT = AudioFormat.ENCODING_PCM_16BIT;
    static final int MAX_PLAYBACK_QUEUE_ITEMS = 128;
    static final int MAX_PLAYBACK_QUEUE_BYTES = 512 * 1024;

    public interface CallListener {
        void onStateChanged(String state);
        void onUserTranscript(String text);
        void onAssistantDelta(String delta);
        void onAssistantDone(String fullText);
        void onError(String message);
        void onClosed();
    }

    private final Context mContext;
    private AudioRecord mAudioRecord;
    private volatile AudioTrack mAudioTrack;
    private AcousticEchoCanceler mAec;
    private NoiseSuppressor mNs;
    private WebSocketClient mSocket;
    private Thread mCaptureThread;
    private CallListener mListener;

    private final Object mPlaybackLock = new Object();
    private final ArrayDeque<byte[]> mPlaybackQueue = new ArrayDeque<>();
    private int mPlaybackQueuedBytes = 0;
    private boolean mPlaybackStopped = false;
    private volatile long mPlaybackGeneration = 0;
    private Thread mPlaybackThread;

    private volatile boolean mIsRecording = false;
    private volatile boolean mMuted = false;
    private volatile boolean mRunning = false;
    private volatile boolean mAecEnabled = false;
    private String mActiveItemId = null;

    public VoiceManager(Context context) {
        mContext = context.getApplicationContext();
    }

    public boolean isAecEnabled() {
        return mAecEnabled;
    }

    public boolean isRecording() {
        return mIsRecording;
    }

    public void setMuted(boolean muted) {
        mMuted = muted;
    }

    public boolean isMuted() {
        return mMuted;
    }

    public void setSpeakerphone(boolean enabled) {
        try {
            AudioManager am = (AudioManager) mContext.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) {
                am.setMode(AudioManager.MODE_IN_COMMUNICATION);
                am.setSpeakerphoneOn(enabled);
            }
        } catch (Throwable ignored) {}
    }

    public synchronized boolean initAudioCapture() {
        if (!mRunning) return false;
        int bufferSize = AudioRecord.getMinBufferSize(SAMPLE_RATE_HZ, CHANNEL_CONFIG, AUDIO_FORMAT);
        if (bufferSize <= 0) bufferSize = 4800;

        try {
            mAudioRecord = new AudioRecord(
                MediaRecorder.AudioSource.VOICE_COMMUNICATION,
                SAMPLE_RATE_HZ,
                CHANNEL_CONFIG,
                AUDIO_FORMAT,
                Math.max(bufferSize * 2, 9600)
            );
            if (mAudioRecord.getState() != AudioRecord.STATE_INITIALIZED) {
                mAudioRecord.release();
                mAudioRecord = null;
                return false;
            }

            if (AcousticEchoCanceler.isAvailable()) {
                mAec = AcousticEchoCanceler.create(mAudioRecord.getAudioSessionId());
                if (mAec != null) {
                    mAec.setEnabled(true);
                    mAecEnabled = mAec.getEnabled();
                }
            }

            if (NoiseSuppressor.isAvailable()) {
                mNs = NoiseSuppressor.create(mAudioRecord.getAudioSessionId());
                if (mNs != null) {
                    mNs.setEnabled(true);
                }
            }

            int playBuf = AudioTrack.getMinBufferSize(
                SAMPLE_RATE_HZ, AudioFormat.CHANNEL_OUT_MONO, AUDIO_FORMAT);
            if (playBuf <= 0) playBuf = 4800;
            mAudioTrack = createAudioTrack(Math.max(playBuf * 2, 9600));
            synchronized (mPlaybackLock) {
                mPlaybackStopped = false;
            }
            return true;
        } catch (Throwable t) {
            releaseAudioResourcesOnly();
            return false;
        }
    }

    AudioTrack createAudioTrack(int bufferSizeBytes) {
        return new AudioTrack.Builder()
            .setAudioAttributes(new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
                .build())
            .setAudioFormat(new AudioFormat.Builder()
                .setSampleRate(SAMPLE_RATE_HZ)
                .setEncoding(AUDIO_FORMAT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build())
            .setBufferSizeInBytes(bufferSizeBytes)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build();
    }

    private synchronized void releaseAudioResourcesOnly() {
        mIsRecording = false;
        stopPlaybackWorker();
        if (mCaptureThread != null) {
            mCaptureThread.interrupt();
            mCaptureThread = null;
        }
        if (mAudioRecord != null) {
            try {
                mAudioRecord.stop();
                mAudioRecord.release();
            } catch (Throwable ignored) {}
            mAudioRecord = null;
        }
        if (mAudioTrack != null) {
            try {
                mAudioTrack.stop();
                mAudioTrack.release();
            } catch (Throwable ignored) {}
            mAudioTrack = null;
        }
        if (mAec != null) {
            try { mAec.release(); } catch (Throwable ignored) {}
            mAec = null;
        }
        if (mNs != null) {
            try { mNs.release(); } catch (Throwable ignored) {}
            mNs = null;
        }
    }

    JSONObject allocateVoiceSession(String agentId) throws Exception {
        boolean aecAvail = AcousticEchoCanceler.isAvailable();
        String mode = aecAvail ? "native-aec3-buffered-v1" : "legacy";
        return HostApiClient.createVoiceSession(mContext, agentId, mode);
    }

    WebSocketClient createWebSocketClient(
            String wsUrl, String subprotocol, String origin, WebSocketClient.Listener listener) {
        return new WebSocketClient(wsUrl, subprotocol, origin, listener);
    }

    void connectWebSocketClient(WebSocketClient socket) {
        socket.connect();
    }

    boolean isRunning() {
        return mRunning;
    }

    public void startCall(String agentId, CallListener listener) {
        mListener = listener;
        mRunning = true;
        synchronized (mPlaybackLock) {
            mPlaybackStopped = false;
        }
        new Thread(() -> runStartCall(agentId), "rokbot-voice-init").start();
    }

    void runStartCall(String agentId) {
        boolean audioInitialized = false;
        try {
            notifyState(Localize.t(mContext, "正在创建语音会话…", "Allocating voice session..."));
            JSONObject session = allocateVoiceSession(agentId);
            if (!mRunning) return;

            String secret = session.optString("clientSecret", "");
            String rawWsUrl = HostApiClient.extractVoiceWebsocketUrl(session);
            if (!HostApiClient.isValidVoiceCredential(mContext, session)) {
                throw new IllegalStateException(Localize.t(mContext,
                        "语音会话凭证无效",
                        "Invalid voice session credentials"));
            }
            String wsUrl = HostApiClient.rewriteVoiceWebsocketUrl(mContext, rawWsUrl);
            String origin = HostApiClient.resolveVoiceOrigin(mContext, rawWsUrl);

            if (!mRunning) return;
            audioInitialized = initAudioCapture();
            if (!mRunning) {
                stop();
                return;
            }
            if (!audioInitialized) {
                notifyState(Localize.t(mContext,
                        "麦克风硬件不可用，已切换文本轮次",
                        "Audio hardware unavailable; text-turn fallback active"));
            }

            notifyState(Localize.t(mContext, "正在连接实时语音…", "Connecting WebSocket..."));
            WebSocketClient socket = createWebSocketClient(
                    wsUrl,
                    "xai-client-secret." + secret,
                    origin,
                    new WebSocketClient.Listener() {
                        @Override
                        public void onOpen(String negotiatedProtocol) {
                            if (!mRunning) {
                                stop();
                                return;
                            }
                            notifyState(Localize.t(mContext, "已连接 (24kHz PCM)", "Connected (24kHz PCM)"));
                            sendSessionUpdate();
                            start();
                        }

                        @Override
                        public void onTextMessage(String text) {
                            handleServerFrame(text);
                        }

                        @Override
                        public void onClosed(int code, String reason) {
                            stop();
                            if (mListener != null) mListener.onClosed();
                        }

                        @Override
                        public void onError(Throwable error) {
                            if (Storage.isTailcatEnabled(mContext)) {
                                TailcatManager.get().onRequestFailure(mContext);
                            }
                            if (mListener != null) {
                                mListener.onError(error.getMessage() != null ? error.getMessage() : error.getClass().getSimpleName());
                            }
                        }
                    }
            );
            synchronized (this) {
                if (!mRunning) {
                    stop();
                    return;
                }
                mSocket = socket;
            }
            connectWebSocketClient(socket);
        } catch (Throwable t) {
            boolean wasRunning = mRunning;
            stop();
            if (wasRunning && mListener != null) {
                mListener.onError(t.getMessage() != null ? t.getMessage() : t.getClass().getSimpleName());
            }
        }
    }

    private void sendSessionUpdate() {
        try {
            JSONObject fmt = new JSONObject().put("type", "audio/pcm").put("rate", SAMPLE_RATE_HZ);
            JSONObject req = new JSONObject()
                .put("type", "session.update")
                .put("session", new JSONObject().put("audio", new JSONObject().put("input", new JSONObject().put("format", fmt))));
            if (mSocket != null) mSocket.sendText(req.toString());
        } catch (Throwable ignored) {}
    }

    public void commitAudioBuffer() {
        try {
            if (mSocket != null && mSocket.isOpen()) {
                mSocket.sendText(new JSONObject().put("type", "input_audio_buffer.commit").toString());
            }
        } catch (Throwable ignored) {}
    }

    public void cancelResponse() {
        flushPlayback();
        try {
            if (mSocket != null && mSocket.isOpen()) {
                mSocket.sendText(new JSONObject().put("type", "response.cancel").toString());
            }
        } catch (Throwable ignored) {}
    }

    public void sendPcmFrame(byte[] pcmBytes) {
        if (mSocket == null || !mSocket.isOpen() || pcmBytes == null || pcmBytes.length == 0) return;
        try {
            String b64 = Base64.encodeToString(pcmBytes, Base64.NO_WRAP);
            mSocket.sendAudioText(new JSONObject()
                .put("type", "input_audio_buffer.append")
                .put("audio", b64)
                .toString());
        } catch (Throwable ignored) {}
    }

    public void hangUp() {
        mRunning = false;
        WebSocketClient socket;
        synchronized (this) {
            socket = mSocket;
        }
        try {
            if (socket != null) {
                if (socket.isOpen()) {
                    socket.sendText(new JSONObject().put("type", "session.close").toString());
                }
                socket.close(1000, "hung-up");
            }
        } catch (Throwable ignored) {}
        stop();
    }

    void handleServerFrame(String raw) {
        try {
            JSONObject ev = new JSONObject(raw);
            String type = ev.optString("type", "");
            switch (type) {
                case "session.created":
                    notifyState(mAecEnabled ? "Listening (AEC Active)" : "Listening");
                    break;
                case "input_audio_buffer.speech_started":
                    flushPlayback();
                    notifyState("Listening (Speaking...)");
                    break;
                case "input_audio_buffer.speech_stopped":
                    notifyState("Transcribing...");
                    break;
                case "conversation.item.input_audio_transcription.completed": {
                    String tr = ev.optString("transcript", "");
                    if (!tr.isEmpty() && mListener != null) mListener.onUserTranscript(tr);
                    break;
                }
                case "response.created":
                    notifyState("Assistant responding...");
                    break;
                case "response.audio_transcript.delta": {
                    String delta = ev.optString("delta", "");
                    if (!delta.isEmpty() && mListener != null) mListener.onAssistantDelta(delta);
                    break;
                }
                case "response.audio.delta": {
                    mActiveItemId = ev.optString("item_id", mActiveItemId);
                    String deltaB64 = ev.optString("delta", "");
                    if (!deltaB64.isEmpty()) {
                        byte[] pcm = Base64.decode(deltaB64, Base64.DEFAULT);
                        playPcm(pcm);
                    }
                    break;
                }
                case "response.audio.done": {
                    String itemId = ev.optString("item_id", mActiveItemId);
                    if (itemId != null && !itemId.isEmpty() && mSocket != null && mSocket.isOpen()) {
                        mSocket.sendText(new JSONObject()
                            .put("type", "response.playback.done")
                            .put("item_id", itemId)
                            .toString());
                    }
                    break;
                }
                case "response.audio_transcript.done": {
                    String full = ev.optString("transcript", "");
                    if (mListener != null) mListener.onAssistantDone(full);
                    break;
                }
                case "response.done":
                case "response.cancelled":
                    if (mListener != null) mListener.onAssistantDone("");
                    notifyState(mAecEnabled ? "Listening (AEC Active)" : "Listening");
                    break;
                case "error": {
                    JSONObject err = ev.optJSONObject("error");
                    String msg = err != null ? err.optString("message", "Voice error") : "Voice error";
                    if (mListener != null) mListener.onError(msg);
                    break;
                }
            }
        } catch (Throwable ignored) {}
    }

    void playPcm(byte[] pcm) {
        if (!mRunning || mAudioTrack == null || pcm == null || pcm.length == 0) return;
        if (pcm.length > MAX_PLAYBACK_QUEUE_BYTES) return;
        synchronized (mPlaybackLock) {
            if (mPlaybackStopped || !mRunning || mAudioTrack == null) return;
            while (mPlaybackQueue.size() >= MAX_PLAYBACK_QUEUE_ITEMS
                    || mPlaybackQueuedBytes + pcm.length > MAX_PLAYBACK_QUEUE_BYTES) {
                byte[] dropped = mPlaybackQueue.pollFirst();
                if (dropped == null) break;
                mPlaybackQueuedBytes -= dropped.length;
            }
            mPlaybackQueue.addLast(pcm);
            mPlaybackQueuedBytes += pcm.length;
            if (mPlaybackThread == null) {
                Thread worker = new Thread(this::playbackLoop, "rokbot-voice-playback");
                worker.setDaemon(true);
                mPlaybackThread = worker;
                worker.start();
            }
            mPlaybackLock.notifyAll();
        }
    }

    private void playbackLoop() {
        try {
            while (true) {
                byte[] pcm;
                AudioTrack track;
                long gen;
                synchronized (mPlaybackLock) {
                    while (mPlaybackQueue.isEmpty() && !mPlaybackStopped && mRunning) {
                        try {
                            mPlaybackLock.wait();
                        } catch (InterruptedException e) {
                            return;
                        }
                    }
                    if (mPlaybackStopped || !mRunning) {
                        return;
                    }
                    pcm = mPlaybackQueue.pollFirst();
                    if (pcm != null) {
                        mPlaybackQueuedBytes -= pcm.length;
                    }
                    track = mAudioTrack;
                    gen = mPlaybackGeneration;
                }
                if (pcm != null && track != null && gen == mPlaybackGeneration && !mPlaybackStopped && mRunning) {
                    writePlaybackPcm(track, pcm);
                }
            }
        } finally {
            synchronized (mPlaybackLock) {
                if (mPlaybackThread == Thread.currentThread()) {
                    mPlaybackThread = null;
                }
            }
        }
    }

    private void stopPlaybackWorker() {
        Thread worker;
        synchronized (mPlaybackLock) {
            mPlaybackStopped = true;
            mPlaybackQueue.clear();
            mPlaybackQueuedBytes = 0;
            mPlaybackGeneration++;
            worker = mPlaybackThread;
            mPlaybackThread = null;
            mPlaybackLock.notifyAll();
        }
        if (worker != null) {
            worker.interrupt();
        }
    }

    void writePlaybackPcm(AudioTrack track, byte[] pcm) {
        try {
            if (track.getPlayState() != AudioTrack.PLAYSTATE_PLAYING) {
                track.play();
            }
            track.write(pcm, 0, pcm.length);
        } catch (Throwable ignored) {}
    }

    void flushAudioTrack(AudioTrack track) {
        try {
            track.pause();
            track.flush();
            track.play();
        } catch (Throwable ignored) {}
    }

    void flushPlayback() {
        synchronized (mPlaybackLock) {
            mPlaybackQueue.clear();
            mPlaybackQueuedBytes = 0;
            mPlaybackGeneration++;
            mPlaybackLock.notifyAll();
        }
        AudioTrack track = mAudioTrack;
        if (track != null) {
            flushAudioTrack(track);
        }
    }

    int getPlaybackQueueSizeForTest() {
        synchronized (mPlaybackLock) {
            return mPlaybackQueue.size();
        }
    }

    int getPlaybackQueuedBytesForTest() {
        synchronized (mPlaybackLock) {
            return mPlaybackQueuedBytes;
        }
    }

    boolean isPlaybackWorkerAliveForTest() {
        synchronized (mPlaybackLock) {
            return mPlaybackThread != null && mPlaybackThread.isAlive();
        }
    }

    void setAudioTrackForTest(AudioTrack track) {
        mAudioTrack = track;
    }

    public synchronized void start() {
        if (mRunning && mAudioRecord != null && !mIsRecording) {
            mIsRecording = true;
            mAudioRecord.startRecording();
            if (mAudioTrack != null) {
                try { mAudioTrack.play(); } catch (Throwable ignored) {}
            }
            mCaptureThread = new Thread(() -> {
                byte[] frame = new byte[1920]; // 40ms @ 24kHz 16-bit mono
                while (mIsRecording && mRunning) {
                    AudioRecord rec = mAudioRecord;
                    if (rec == null) break;
                    int read = rec.read(frame, 0, frame.length);
                    if (read > 0 && !mMuted) {
                        byte[] chunk = (read == frame.length) ? frame : java.util.Arrays.copyOf(frame, read);
                        sendPcmFrame(chunk);
                    }
                }
            }, "rokbot-voice-capture");
            mCaptureThread.setDaemon(true);
            mCaptureThread.start();
        }
    }

    public synchronized void stop() {
        mRunning = false;
        stopPlaybackWorker();
        WebSocketClient socket = mSocket;
        mSocket = null;
        if (socket != null) {
            try { socket.close(1000, "stopped"); } catch (Throwable ignored) {}
        }
        releaseAudioResourcesOnly();
        try {
            AudioManager am = (AudioManager) mContext.getSystemService(Context.AUDIO_SERVICE);
            if (am != null) am.setMode(AudioManager.MODE_NORMAL);
        } catch (Throwable ignored) {}
    }

    private void notifyState(String state) {
        if (mListener != null) mListener.onStateChanged(state);
    }

    // ---- One-shot WAV recorder for speech-to-text dictation (/local/audio/transcriptions) ----
    public static class DictationRecorder {
        public static final int DICTATION_SAMPLE_RATE_HZ = 16000;
        public static final int MAX_DICTATION_SECONDS = 180;
        public static final int MAX_DICTATION_PCM_BYTES = DICTATION_SAMPLE_RATE_HZ * 2 * MAX_DICTATION_SECONDS;

        private AudioRecord mRec;
        private volatile boolean mActive = false;
        private Thread mThread;
        private final ByteArrayOutputStream mPcm = new ByteArrayOutputStream();

        AudioRecord createAudioRecord(int minBuf) {
            return new AudioRecord(MediaRecorder.AudioSource.MIC, DICTATION_SAMPLE_RATE_HZ,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, minBuf * 2);
        }

        AudioRecord getRecorderForTest() {
            return mRec;
        }

        int getPcmSizeForTest() {
            synchronized (mPcm) {
                return mPcm.size();
            }
        }

        int appendPcmBounded(byte[] buf, int offset, int len) {
            if (buf == null || len <= 0) return 0;
            synchronized (mPcm) {
                int remaining = MAX_DICTATION_PCM_BYTES - mPcm.size();
                if (remaining <= 0) return 0;
                int toWrite = Math.min(len, remaining);
                mPcm.write(buf, offset, toWrite);
                return toWrite;
            }
        }

        private void releaseRecorderQuietly() {
            AudioRecord rec = mRec;
            mRec = null;
            if (rec != null) {
                try { rec.stop(); } catch (Throwable ignored) {}
                try { rec.release(); } catch (Throwable ignored) {}
            }
        }

        public boolean start() {
            int minBuf = AudioRecord.getMinBufferSize(DICTATION_SAMPLE_RATE_HZ, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT);
            if (minBuf <= 0) minBuf = 3200;
            boolean started = false;
            try {
                mRec = createAudioRecord(minBuf);
                if (mRec == null || mRec.getState() != AudioRecord.STATE_INITIALIZED) {
                    releaseRecorderQuietly();
                    return false;
                }
                synchronized (mPcm) {
                    mPcm.reset();
                }
                mActive = true;
                mRec.startRecording();
                mThread = new Thread(() -> {
                    byte[] buf = new byte[1600];
                    while (mActive) {
                        AudioRecord rec = mRec;
                        if (rec == null) break;
                        int n = rec.read(buf, 0, buf.length);
                        if (n > 0) {
                            int written = appendPcmBounded(buf, 0, n);
                            if (written < n) {
                                mActive = false;
                                break;
                            }
                        } else if (n < 0) {
                            break;
                        }
                    }
                }, "rokbot-stt-rec");
                mThread.start();
                started = true;
                return true;
            } catch (Throwable t) {
                mActive = false;
                if (!started) {
                    releaseRecorderQuietly();
                }
                return false;
            }
        }

        public byte[] stopAndEncodeWav() {
            mActive = false;
            if (mThread != null) {
                try { mThread.join(500); } catch (InterruptedException ignored) {}
            }
            releaseRecorderQuietly();
            byte[] pcmBytes;
            synchronized (mPcm) { pcmBytes = mPcm.toByteArray(); }
            return wrapPcmAsWav(pcmBytes, DICTATION_SAMPLE_RATE_HZ, 1, 16);
        }

        public static byte[] wrapPcmAsWav(byte[] pcm, int sampleRate, int channels, int bitsPerSample) {
            ByteBuffer header = ByteBuffer.allocate(44).order(ByteOrder.LITTLE_ENDIAN);
            int byteRate = sampleRate * channels * (bitsPerSample / 8);
            header.put("RIFF".getBytes());
            header.putInt(36 + pcm.length);
            header.put("WAVE".getBytes());
            header.put("fmt ".getBytes());
            header.putInt(16);
            header.putShort((short) 1);
            header.putShort((short) channels);
            header.putInt(sampleRate);
            header.putInt(byteRate);
            header.putShort((short) (channels * (bitsPerSample / 8)));
            header.putShort((short) bitsPerSample);
            header.put("data".getBytes());
            header.putInt(pcm.length);
            byte[] wav = new byte[44 + pcm.length];
            System.arraycopy(header.array(), 0, wav, 0, 44);
            System.arraycopy(pcm, 0, wav, 44, pcm.length);
            return wav;
        }
    }
}
