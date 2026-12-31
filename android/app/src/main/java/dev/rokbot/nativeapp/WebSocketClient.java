package dev.rokbot.nativeapp;

import android.util.Base64;
import java.io.BufferedInputStream;
import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ProtocolException;
import java.net.Socket;
import java.net.URI;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.ArrayDeque;
import java.util.Iterator;
import java.util.Locale;
import javax.net.ssl.SSLParameters;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

public class WebSocketClient {
    public interface Listener {
        void onOpen(String negotiatedProtocol);
        void onTextMessage(String text);
        void onClosed(int code, String reason);
        void onError(Throwable error);
    }

    private static final String WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
    static final int MAX_MESSAGE_BYTES = 16 * 1024 * 1024;

    // Most audio that may wait in the send queue. VoiceManager sends a 40 ms frame (1920 bytes of 24 kHz
    // mono 16-bit PCM, about 2.6 KB as base64 JSON) 25 times a second, so 64 KiB is about one second of
    // audio. The queue only grows once the OS send buffer is full too, i.e. when the uplink is slower than
    // the audio; the oldest pending audio is then dropped instead of piling up without bound.
    private static final int MAX_PENDING_AUDIO_BYTES = 64 * 1024;
    // close() skips queued audio that has already waited this long: it is backlog, and the hang-up should not
    // wait behind it. A socket that keeps up writes each frame within a millisecond of sendAudioText(), so on a
    // healthy network nothing is skipped and the last frames before a hang-up still go out; the margin covers
    // a writer thread that is briefly not scheduled.
    private static final long STALE_AUDIO_MS = 200;
    // How long close() gives the writer to hand the queued control frames and the close frame to the OS.
    // A healthy socket takes them at once; after the deadline the uplink is stalled and the socket is
    // aborted, which also unblocks a write stuck on a full send buffer.
    private static final long CLOSE_TIMEOUT_MS = 1000;

    private final URI mUri;
    private final String mSubprotocol;
    private final String mOrigin;
    private final Listener mListener;
    private final SecureRandom mRandom = new SecureRandom();
    private final Object mWriteLock = new Object();
    // Outgoing frames in send order, drained by a single writer thread. Guarded by mQueueLock.
    private final Object mQueueLock = new Object();
    private final ArrayDeque<OutFrame> mQueue = new ArrayDeque<>();
    private long mPendingAudioBytes = 0;
    private boolean mWriterStopped = false;
    private boolean mSocketClosed = false;

    private volatile Socket mRawSocket;
    private Socket mSocket;
    private OutputStream mOut;
    private volatile boolean mClosed = false;
    private volatile boolean mOpen = false;
    private volatile boolean mCloseFrameWritten = false;
    private Thread mReadThread;

    private static final class OutFrame {
        final int opcode;
        final byte[] payload;
        final boolean audio;
        final long queuedAtNs = System.nanoTime();

        OutFrame(int opcode, byte[] payload, boolean audio) {
            this.opcode = opcode;
            this.payload = payload;
            this.audio = audio;
        }
    }

    public WebSocketClient(String url, String subprotocol, Listener listener) {
        this(url, subprotocol, null, listener);
    }

    public WebSocketClient(String url, String subprotocol, String origin, Listener listener) {
        mUri = URI.create(url);
        mSubprotocol = subprotocol;
        mOrigin = origin;
        mListener = listener;
    }

    public void connect() {
        mReadThread = new Thread(this::run, "rokbot-ws-client");
        mReadThread.setDaemon(true);
        mReadThread.start();
    }

    public boolean isOpen() {
        return mOpen && !mClosed;
    }

    public void sendText(String text) {
        queueText(text, false);
    }

    // For real-time audio such as input_audio_buffer.append. Audio keeps its place in send order with the
    // sendText() frames around it, but when the uplink falls behind, the oldest pending audio beyond
    // MAX_PENDING_AUDIO_BYTES is dropped, and close() skips audio that has waited STALE_AUDIO_MS. Frames sent
    // with sendText() are never dropped.
    public void sendAudioText(String text) {
        queueText(text, true);
    }

    private void queueText(String text, boolean audio) {
        if (!isOpen() || text == null) return;
        enqueue(new OutFrame(0x1, text.getBytes(StandardCharsets.UTF_8), audio));
    }

    public void close(int code, String reason) {
        if (mClosed) return;
        mClosed = true;
        final byte[] reasonBytes = reason != null ? reason.getBytes(StandardCharsets.UTF_8) : new byte[0];
        final byte[] payload = new byte[2 + reasonBytes.length];
        payload[0] = (byte) ((code >> 8) & 0xff);
        payload[1] = (byte) (code & 0xff);
        System.arraycopy(reasonBytes, 0, payload, 2, reasonBytes.length);
        boolean queued = false;
        synchronized (mQueueLock) {
            if (mOpen && !mWriterStopped) {
                // Backlogged audio is stale once the call ends; the close frame follows the control frames.
                dropStaleAudioLocked();
                mQueue.addLast(new OutFrame(0x8, payload, false));
                mQueueLock.notifyAll();
                queued = true;
            }
        }
        if (!queued) {
            closeSocketQuietly();
            return;
        }
        Thread timeout = new Thread(this::awaitCloseOrAbort, "rokbot-ws-close-timeout");
        timeout.setDaemon(true);
        timeout.start();
    }

    private void enqueue(OutFrame frame) {
        synchronized (mQueueLock) {
            if (mClosed || mWriterStopped) return;
            mQueue.addLast(frame);
            if (frame.audio) {
                mPendingAudioBytes += frame.payload.length;
                trimAudioLocked();
            }
            mQueueLock.notifyAll();
        }
    }

    // Drops the oldest pending audio until at most MAX_PENDING_AUDIO_BYTES is pending. Control frames stay.
    private void trimAudioLocked() {
        Iterator<OutFrame> it = mQueue.iterator();
        while (mPendingAudioBytes > MAX_PENDING_AUDIO_BYTES && it.hasNext()) {
            OutFrame frame = it.next();
            if (frame.audio) {
                it.remove();
                mPendingAudioBytes -= frame.payload.length;
            }
        }
    }

    // Drops pending audio that has waited STALE_AUDIO_MS or longer. Control frames stay.
    private void dropStaleAudioLocked() {
        long now = System.nanoTime();
        Iterator<OutFrame> it = mQueue.iterator();
        while (it.hasNext()) {
            OutFrame frame = it.next();
            if (frame.audio && now - frame.queuedAtNs >= STALE_AUDIO_MS * 1000000L) {
                it.remove();
                mPendingAudioBytes -= frame.payload.length;
            }
        }
    }

    private void writeLoop() {
        while (true) {
            OutFrame frame;
            synchronized (mQueueLock) {
                while (mQueue.isEmpty() && !mWriterStopped) {
                    try {
                        mQueueLock.wait();
                    } catch (InterruptedException e) {
                        return;
                    }
                }
                if (mWriterStopped) return;
                frame = mQueue.pollFirst();
                if (frame.audio) mPendingAudioBytes -= frame.payload.length;
            }
            try {
                sendFrame(frame.opcode, frame.payload);
            } catch (Throwable t) {
                // Once closing, the socket may be aborted under a stuck write; that is not an error.
                if (mClosed) {
                    closeSocketQuietly();
                } else {
                    fail(t);
                }
                return;
            }
            if (frame.opcode == 0x8) {
                mCloseFrameWritten = true;
                closeSocketQuietly();
                return;
            }
        }
    }

    private void awaitCloseOrAbort() {
        long deadline = System.nanoTime() + CLOSE_TIMEOUT_MS * 1000000L;
        synchronized (mQueueLock) {
            long left;
            while (!mSocketClosed && (left = deadline - System.nanoTime()) > 0) {
                try {
                    mQueueLock.wait(Math.max(1L, left / 1000000L));
                } catch (InterruptedException e) {
                    break;
                }
            }
            if (mSocketClosed) return;
        }
        abortSocket();
    }

    // Closes the TCP socket under any TLS layer, which unblocks a write stuck on a full send buffer (closing
    // an SSLSocket first tries to send close_notify and can block behind it). Unless the close frame already
    // reached the OS, linger 0 resets the connection instead of leaving stale audio queued in the kernel.
    private void abortSocket() {
        Socket raw = mRawSocket;
        if (raw != null) {
            if (!mCloseFrameWritten) {
                try {
                    raw.setSoLinger(true, 0);
                } catch (Throwable ignored) {}
            }
            try {
                raw.close();
            } catch (Throwable ignored) {}
        }
        closeSocketQuietly();
    }

    private void run() {
        try {
            String scheme = mUri.getScheme() != null ? mUri.getScheme().toLowerCase(Locale.US) : "ws";
            boolean secure = "wss".equals(scheme);
            String host = mUri.getHost();
            int port = mUri.getPort();
            if (port == -1) port = secure ? 443 : 80;
            String path = mUri.getRawPath();
            if (path == null || path.isEmpty()) path = "/";
            if (mUri.getRawQuery() != null) path += "?" + mUri.getRawQuery();

            Socket plain = new Socket();
            plain.connect(new InetSocketAddress(host, port), 15000);
            plain.setTcpNoDelay(true);
            mRawSocket = plain;

            if (secure) {
                SSLSocketFactory factory = (SSLSocketFactory) SSLSocketFactory.getDefault();
                SSLSocket ssl = (SSLSocket) factory.createSocket(plain, host, port, true);
                SSLParameters params = ssl.getSSLParameters();
                params.setEndpointIdentificationAlgorithm("HTTPS");
                ssl.setSSLParameters(params);
                ssl.startHandshake();
                mSocket = ssl;
            } else {
                mSocket = plain;
            }

            mOut = mSocket.getOutputStream();
            BufferedInputStream in = new BufferedInputStream(mSocket.getInputStream(), 16384);

            byte[] nonce = new byte[16];
            mRandom.nextBytes(nonce);
            String wsKey = Base64.encodeToString(nonce, Base64.NO_WRAP);
            String hostHeader = ((secure && port == 443) || (!secure && port == 80)) ? host : (host + ":" + port);

            StringBuilder req = new StringBuilder();
            req.append("GET ").append(path).append(" HTTP/1.1\r\n");
            req.append("Host: ").append(hostHeader).append("\r\n");
            req.append("Upgrade: websocket\r\n");
            req.append("Connection: Upgrade\r\n");
            req.append("Sec-WebSocket-Key: ").append(wsKey).append("\r\n");
            req.append("Sec-WebSocket-Version: 13\r\n");
            if (mOrigin != null && !mOrigin.isEmpty()) {
                req.append("Origin: ").append(mOrigin).append("\r\n");
            }
            if (mSubprotocol != null && !mSubprotocol.isEmpty()) {
                req.append("Sec-WebSocket-Protocol: ").append(mSubprotocol).append("\r\n");
            }
            req.append("\r\n");
            mOut.write(req.toString().getBytes(StandardCharsets.US_ASCII));
            mOut.flush();

            String statusLine = readHeaderLine(in);
            if (statusLine == null || !statusLine.contains("101")) {
                throw new IOException("WebSocket upgrade failed: " + statusLine);
            }

            String acceptHeader = null;
            String negotiatedProto = null;
            String headerLine;
            while ((headerLine = readHeaderLine(in)) != null && !headerLine.isEmpty()) {
                int colon = headerLine.indexOf(':');
                if (colon > 0) {
                    String name = headerLine.substring(0, colon).trim().toLowerCase(Locale.US);
                    String val = headerLine.substring(colon + 1).trim();
                    if ("sec-websocket-accept".equals(name)) acceptHeader = val;
                    else if ("sec-websocket-protocol".equals(name)) negotiatedProto = val;
                }
            }

            String expectedAccept = Base64.encodeToString(
                MessageDigest.getInstance("SHA-1").digest((wsKey + WS_GUID).getBytes(StandardCharsets.US_ASCII)),
                Base64.NO_WRAP
            );
            if (!expectedAccept.equals(acceptHeader)) {
                throw new IOException("Invalid Sec-WebSocket-Accept from server");
            }

            Thread writer = new Thread(this::writeLoop, "rokbot-ws-writer");
            writer.setDaemon(true);
            writer.start();
            mOpen = true;
            if (mListener != null) mListener.onOpen(negotiatedProto);

            readFrames(in);
        } catch (Throwable t) {
            if (!mClosed) fail(t);
        }
    }

    void readFrames(InputStream in) throws IOException {
        ByteArrayOutputStream fragmentBuf = new ByteArrayOutputStream();
        int fragmentOpcode = -1;

        while (!mClosed) {
            int b0 = in.read();
            if (b0 < 0) break;
            int b1 = in.read();
            if (b1 < 0) throw new EOFException("Unexpected EOF in WebSocket frame");

            boolean fin = (b0 & 0x80) != 0;
            int opcode = b0 & 0x0f;
            boolean masked = (b1 & 0x80) != 0;
            long len = b1 & 0x7f;

            if (len == 126) {
                byte[] ext = readExact(in, 2);
                len = ((ext[0] & 0xff) << 8) | (ext[1] & 0xff);
            } else if (len == 127) {
                byte[] ext = readExact(in, 8);
                len = 0;
                for (int i = 0; i < 8; i++) {
                    len = (len << 8) | (ext[i] & 0xffL);
                }
            }

            if (len < 0 || len > MAX_MESSAGE_BYTES) {
                fragmentBuf.reset();
                throw new ProtocolException("WebSocket frame too large: " + len);
            }
            if (opcode == 0x0) {
                if (fragmentOpcode == -1) {
                    fragmentBuf.reset();
                    throw new ProtocolException("Unexpected WebSocket continuation frame");
                }
                long cumulativeBytes = (long) fragmentBuf.size() + len;
                if (cumulativeBytes > MAX_MESSAGE_BYTES) {
                    fragmentBuf.reset();
                    throw new ProtocolException(
                        "WebSocket fragmented message too large: " + cumulativeBytes + " > " + MAX_MESSAGE_BYTES
                    );
                }
            }

            byte[] maskKey = masked ? readExact(in, 4) : null;
            byte[] payload = readExact(in, (int) len);
            if (maskKey != null) {
                for (int i = 0; i < payload.length; i++) {
                    payload[i] ^= maskKey[i % 4];
                }
            }

            if (opcode == 0x8) {
                int code = 1000;
                String reason = "";
                if (payload.length >= 2) {
                    code = ((payload[0] & 0xff) << 8) | (payload[1] & 0xff);
                    if (payload.length > 2) {
                        reason = new String(payload, 2, payload.length - 2, StandardCharsets.UTF_8);
                    }
                }
                mClosed = true;
                closeSocketQuietly();
                if (mListener != null) mListener.onClosed(code, reason);
                return;
            } else if (opcode == 0x9) {
                enqueue(new OutFrame(0xA, payload, false)); // Pong, via the writer so a stuck write cannot block reads
            } else if (opcode == 0xA) {
                // Ignore Pong
            } else if (opcode == 0x1 || opcode == 0x2 || opcode == 0x0) {
                if (opcode != 0x0) {
                    fragmentOpcode = opcode;
                    fragmentBuf.reset();
                }
                long cumulativeBytes = (long) fragmentBuf.size() + payload.length;
                if (cumulativeBytes > MAX_MESSAGE_BYTES) {
                    fragmentBuf.reset();
                    throw new ProtocolException(
                        "WebSocket fragmented message too large: " + cumulativeBytes + " > " + MAX_MESSAGE_BYTES
                    );
                }
                fragmentBuf.write(payload);
                if (fin) {
                    byte[] full = fragmentBuf.toByteArray();
                    if (fragmentBuf.size() > 64 * 1024) {
                        fragmentBuf = new ByteArrayOutputStream();
                    } else {
                        fragmentBuf.reset();
                    }
                    int completedOpcode = fragmentOpcode;
                    fragmentOpcode = -1;
                    if (completedOpcode == 0x1 && mListener != null) {
                        mListener.onTextMessage(new String(full, StandardCharsets.UTF_8));
                    }
                }
            }
        }
        if (!mClosed) {
            mClosed = true;
            closeSocketQuietly();
            if (mListener != null) mListener.onClosed(1006, "EOF");
        }
    }

    private void sendFrame(int opcode, byte[] payload) throws IOException {
        if (mOut == null) throw new IOException("WebSocket not connected");
        byte[] mask = new byte[4];
        mRandom.nextBytes(mask);
        int len = payload.length;

        ByteArrayOutputStream frame = new ByteArrayOutputStream(14 + len);
        frame.write(0x80 | (opcode & 0x0f));
        if (len <= 125) {
            frame.write(0x80 | len);
        } else if (len <= 65535) {
            frame.write(0x80 | 126);
            frame.write((len >> 8) & 0xff);
            frame.write(len & 0xff);
        } else {
            frame.write(0x80 | 127);
            for (int i = 7; i >= 0; i--) {
                frame.write((int) ((len >> (i * 8)) & 0xff));
            }
        }
        frame.write(mask);
        byte[] masked = new byte[len];
        for (int i = 0; i < len; i++) {
            masked[i] = (byte) (payload[i] ^ mask[i % 4]);
        }
        frame.write(masked);

        synchronized (mWriteLock) {
            mOut.write(frame.toByteArray());
            mOut.flush();
        }
    }

    private void fail(Throwable t) {
        mClosed = true;
        closeSocketQuietly();
        if (mListener != null) mListener.onError(t);
    }

    private void closeSocketQuietly() {
        mOpen = false;
        synchronized (mQueueLock) {
            mWriterStopped = true;
            mQueue.clear();
            mPendingAudioBytes = 0;
            mQueueLock.notifyAll();
        }
        try {
            if (mSocket != null) mSocket.close();
        } catch (Throwable ignored) {}
        synchronized (mQueueLock) {
            mSocketClosed = true;
            mQueueLock.notifyAll();
        }
    }

    private static String readHeaderLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int prev = -1;
        int cur;
        while ((cur = in.read()) != -1) {
            if (cur == '\n') {
                byte[] bytes = line.toByteArray();
                int end = (bytes.length > 0 && bytes[bytes.length - 1] == '\r') ? bytes.length - 1 : bytes.length;
                return new String(bytes, 0, end, StandardCharsets.US_ASCII);
            }
            line.write(cur);
            if (line.size() > 16384) throw new IOException("HTTP header line too long");
            prev = cur;
        }
        return line.size() == 0 ? null : new String(line.toByteArray(), StandardCharsets.US_ASCII);
    }

    private static byte[] readExact(InputStream in, int count) throws IOException {
        byte[] buf = new byte[count];
        int off = 0;
        while (off < count) {
            int n = in.read(buf, off, count - off);
            if (n < 0) throw new EOFException("Unexpected EOF reading WebSocket frame");
            off += n;
        }
        return buf;
    }
}
