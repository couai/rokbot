package dev.rokbot.nativeapp;

import okhttp3.OkHttpClient;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

import java.io.IOException;
import java.net.ConnectException;
import java.net.SocketTimeoutException;
import java.util.Collections;
import java.util.concurrent.TimeUnit;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;
import static org.junit.Assert.fail;

public class ProactiveSettingsAndClientTest {
    private MockWebServer server;
    private String baseUrl;
    private OkHttpClient okHttpClient;

    @Before
    public void setUp() throws Exception {
        okHttpClient = new OkHttpClient.Builder()
                .connectTimeout(5, TimeUnit.SECONDS)
                .readTimeout(5, TimeUnit.SECONDS)
                .build();
        HostApiClient.setSharedOkHttpClient(okHttpClient);
        server = new MockWebServer();
        server.start();
        String url = server.url("/").toString();
        baseUrl = url.endsWith("/") ? url.substring(0, url.length() - 1) : url;
    }

    @After
    public void tearDown() throws Exception {
        HostApiClient.setSharedOkHttpClient(null);
        HostApiClient.setGatewayCacheInvalidator(null);
        if (server != null) {
            server.shutdown();
            server = null;
        }
        if (okHttpClient != null) {
            okHttpClient.dispatcher().executorService().shutdown();
            okHttpClient.connectionPool().evictAll();
        }
    }

    @Test
    public void isSafeToRetryMatchesContract() {
        IOException io = new IOException("connection reset");
        ConnectException conn = new ConnectException("refused");
        HostApiClient.ApiException api = new HostApiClient.ApiException(500, "boom");

        assertTrue(HostApiClient.isSafeToRetryOnTransportFailure("GET", "/local/proactive/settings", io));
        assertTrue(HostApiClient.isSafeToRetryOnTransportFailure("HEAD", "/local/proactive/settings", io));
        assertTrue(HostApiClient.isSafeToRetryOnTransportFailure("POST", "/api/listAgents", io));
        assertTrue(HostApiClient.isSafeToRetryOnTransportFailure("POST", "/api/getAgentTranscriptTail?x=1", io));
        assertTrue(HostApiClient.isSafeToRetryOnTransportFailure("POST", "/api/openAgentWindowed", io));
        assertTrue(HostApiClient.isSafeToRetryOnTransportFailure("POST", "/api/search", io));
        assertTrue(HostApiClient.isSafeToRetryOnTransportFailure("PUT", "/local/proactive/settings", conn));

        assertFalse(HostApiClient.isSafeToRetryOnTransportFailure("POST", "/api/sendPrompt", io));
        assertFalse(HostApiClient.isSafeToRetryOnTransportFailure("PUT", "/local/proactive/settings", io));
        assertFalse(HostApiClient.isSafeToRetryOnTransportFailure("GET", "/local/proactive/settings", api));
        assertFalse(HostApiClient.isSafeToRetryOnTransportFailure("GET", "/local/proactive/settings", new RuntimeException("bad")));
    }

    @Test
    public void rawRequestViaOkHttpHandlesGetPostNullBodyAndHeaderOverride() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(200).setBody("{\"ok\":true}"));
        HostApiClient.HttpResult getRes = HostApiClient.rawRequest(
                baseUrl + "/echo", "GET", "tok-123", null, null, 3000, 3000, true,
                Collections.singletonMap("Accept", "text/html"));
        assertEquals(200, getRes.code);
        RecordedRequest req1 = server.takeRequest(2, TimeUnit.SECONDS);
        assertEquals("text/html", req1.getHeader("Accept"));
        assertEquals("Bearer tok-123", req1.getHeader("Authorization"));

        server.enqueue(new MockResponse().setResponseCode(200).setBody("{\"ok\":true}"));
        byte[] json = "{\"enabled\":true}".getBytes("UTF-8");
        HostApiClient.HttpResult postJson = HostApiClient.rawRequest(
                baseUrl + "/echo", "POST", "tok-123", json, "application/json", 3000, 3000, false);
        assertEquals(200, postJson.code);
        RecordedRequest req2 = server.takeRequest(2, TimeUnit.SECONDS);
        assertEquals("{\"enabled\":true}", req2.getBody().readUtf8());
        assertEquals("application/json", req2.getHeader("Accept"));

        server.enqueue(new MockResponse().setResponseCode(200).setBody("{\"ok\":true}"));
        HostApiClient.HttpResult postNull = HostApiClient.rawRequest(
                baseUrl + "/echo", "POST", "tok-123", null, null, 3000, 3000, false);
        assertEquals(200, postNull.code);
        RecordedRequest req3 = server.takeRequest(2, TimeUnit.SECONDS);
        assertEquals("", req3.getBody().readUtf8());
    }

    @Test
    public void rawRequestViaOkHttpRespectsCancelHandle() throws Exception {
        server.enqueue(new MockResponse().setResponseCode(200).setBody("{}").setBodyDelay(2, TimeUnit.SECONDS));

        HostApiClient.CancelHandle handle = new HostApiClient.CancelHandle();
        handle.cancel();
        try {
            HostApiClient.rawRequest(
                    baseUrl + "/slow", "GET", "tok", null, null, 3000, 3000, true, null, handle);
            fail("Expected IOException for cancelled handle");
        } catch (IOException expected) {
            assertTrue(handle.isCancelled());
        }
    }

    @Test
    public void formatLoadErrorHumanizesErrors() {
        String timeoutZh = ProactiveSettingsActivity.formatLoadError(new SocketTimeoutException("timeout"), true);
        assertTrue(timeoutZh.contains("连接超时"));

        String timeoutEn = ProactiveSettingsActivity.formatLoadError(new SocketTimeoutException("timeout"), false);
        assertTrue(timeoutEn.toLowerCase().contains("timed out"));

        String connZh = ProactiveSettingsActivity.formatLoadError(new ConnectException("Connection refused"), true);
        assertTrue(connZh.contains("连接失败"));
        assertTrue(connZh.contains("Connection refused"));

        String authZh = ProactiveSettingsActivity.formatLoadError(new HostApiClient.ApiException(401, "Unauthorized"), true);
        assertTrue(authZh.contains("登录凭证"));

        String srvEn = ProactiveSettingsActivity.formatLoadError(new HostApiClient.ApiException(500, "Internal boom"), false);
        assertTrue(srvEn.contains("Internal boom"));
    }
}
