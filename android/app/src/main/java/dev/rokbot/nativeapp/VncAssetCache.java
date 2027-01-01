package dev.rokbot.nativeapp;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.FutureTask;
import java.util.regex.Pattern;

/**
 * Static noVNC files (about 75 ES modules, styles and icons per page) served from memory.
 *
 * <p>The Host marks them uncacheable and the loopback proxy opens one upstream connection per
 * request, so every open and every Retry used to push the whole set through the tunnel again. A few
 * quick Retries stalled it and the viewer never got to open its socket. Concurrent requests for one
 * file share a single fetch, which keeps running when the page that asked for it is reloaded.
 */
public final class VncAssetCache {
    /** All files expire together, so one page never mixes modules of two noVNC versions for long. */
    static final long MAX_AGE_MS = 10 * 60_000L;

    private static final Pattern ASSET_PATH = Pattern.compile(
            "^/vnc/(?:desktop|fork)/(?:app|core|vendor)/.+\\.[A-Za-z0-9]+$");

    private final ConcurrentHashMap<String, FutureTask<Response>> entries = new ConcurrentHashMap<>();
    private long since;

    /** A complete upstream response, ready to be written to the WebView. */
    public static final class Response {
        public final byte[] head;
        public final byte[] body;
        final boolean reusable;

        Response(byte[] head, byte[] body, boolean reusable) {
            this.head = head;
            this.body = body;
            this.reusable = reusable;
        }
    }

    public static boolean isAssetPath(String rawPath) {
        return rawPath != null && ASSET_PATH.matcher(rawPath).matches();
    }

    /** Called for each viewer page load; drops the files once they are old. */
    public synchronized void onPageLoad(long nowMs) {
        if (nowMs - since < MAX_AGE_MS) return;
        entries.clear();
        since = nowMs;
    }

    public Response get(String key, Callable<Response> fetch) throws Exception {
        FutureTask<Response> created = new FutureTask<>(fetch);
        FutureTask<Response> running = entries.putIfAbsent(key, created);
        FutureTask<Response> task = running != null ? running : created;
        if (running == null) created.run();
        try {
            Response response = task.get();
            if (!response.reusable) entries.remove(key, task);
            return response;
        } catch (ExecutionException e) {
            entries.remove(key, task);
            throw new IOException("Desktop file fetch failed", e.getCause());
        }
    }

    /** Reads one whole response. Throws when the body ends early, so a cut file is never kept. */
    public static Response read(InputStream in) throws Exception {
        byte[] rawHead = ComputerViewerActivity.readHttpHeaderBlock(in, 65536);
        String head = new String(rawHead, StandardCharsets.ISO_8859_1);
        if (!head.startsWith("HTTP/1.") || !head.endsWith("\r\n\r\n")) throw new EOFException("No response");

        StringBuilder kept = new StringBuilder();
        boolean chunked = false;
        int length = -1;
        for (String line : head.trim().split("\r\n")) {
            String lower = line.toLowerCase(Locale.US);
            if (lower.startsWith("transfer-encoding:")) {
                chunked = lower.contains("chunked");
            } else if (lower.startsWith("content-length:")) {
                long parsedLength;
                try {
                    parsedLength = Long.parseLong(lower.substring("content-length:".length()).trim());
                } catch (NumberFormatException nfe) {
                    throw new IOException("Invalid Content-Length", nfe);
                }
                if (parsedLength < 0 || parsedLength > ComputerViewerActivity.MAX_VNC_BODY_BYTES) {
                    throw new IOException("Invalid or oversized Content-Length: " + parsedLength);
                }
                if (length >= 0 && length != (int) parsedLength) {
                    throw new IOException("Conflicting Content-Length");
                }
                length = (int) parsedLength;
            } else if (!lower.startsWith("set-cookie:")) {
                // A replayed Set-Cookie would bring back an expired viewer ticket.
                kept.append(line).append("\r\n");
            }
        }

        byte[] body = chunked ? ComputerViewerActivity.readChunkedBody(in) : readBody(in, length);
        kept.append("Content-Length: ").append(body.length).append("\r\n\r\n");
        boolean ok = head.startsWith(" 200", "HTTP/1.1".length());
        return new Response(
                kept.toString().getBytes(StandardCharsets.ISO_8859_1),
                body,
                ok && (chunked || length >= 0));
    }

    public static byte[] readBody(InputStream in, int length) throws IOException {
        if (length < -1 || length > ComputerViewerActivity.MAX_VNC_BODY_BYTES) {
            throw new IOException("Response body exceeds max size: " + length);
        }
        int cap = length < 0 ? ComputerViewerActivity.MAX_VNC_BODY_BYTES : length;
        ByteArrayOutputStream out = new ByteArrayOutputStream(length > 0 ? Math.min(length, 65536) : 1024);
        byte[] buf = new byte[8192];
        while (out.size() < cap) {
            int want = Math.min(buf.length, cap - out.size());
            int n = in.read(buf, 0, want);
            if (n == -1) {
                if (length < 0) break;
                throw new EOFException("Response body ended early");
            }
            if (n > 0) {
                out.write(buf, 0, n);
            }
        }
        if (length < 0 && in.read() != -1) {
            throw new IOException("Response body exceeds max size");
        }
        return out.toByteArray();
    }
}
