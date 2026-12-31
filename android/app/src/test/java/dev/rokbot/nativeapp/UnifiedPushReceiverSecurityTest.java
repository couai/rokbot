package dev.rokbot.nativeapp;

import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.os.Looper;

import androidx.test.core.app.ApplicationProvider;

import org.json.JSONObject;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.Shadows;
import org.robolectric.annotation.Config;

import java.lang.reflect.Field;
import java.nio.charset.StandardCharsets;
import java.util.concurrent.TimeUnit;

import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

@RunWith(RobolectricTestRunner.class)
@Config(sdk = 34)
public class UnifiedPushReceiverSecurityTest {

    private Context context;
    private NotificationManager notificationManager;
    private UnifiedPushReceiver receiver;
    private MockWebServer mockServer;

    @Before
    public void setUp() throws Exception {
        context = ApplicationProvider.getApplicationContext();
        context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE).edit().clear().commit();
        resetCachedToken();
        resetPushManagerSingleton();
        TailcatManager.get().clearFallback();
        AppContextHolder.setViewingAgentId(null);
        notificationManager = context.getSystemService(NotificationManager.class);
        notificationManager.cancelAll();
        receiver = new UnifiedPushReceiver();
        mockServer = new MockWebServer();
        mockServer.start();
    }

    @After
    public void tearDown() throws Exception {
        try {
            mockServer.shutdown();
        } catch (Throwable ignored) {}
        Storage.clearCredentials(context);
        resetCachedToken();
        resetPushManagerSingleton();
        TailcatManager.get().clearFallback();
        AppContextHolder.setViewingAgentId(null);
    }

    private void seedPairedCredentials(String gatewayUrl) throws Exception {
        SharedPreferences prefs = context.getSharedPreferences("dev.rokbot.nativeapp.prefs", Context.MODE_PRIVATE);
        String token = "test-host-token";
        String fakeCipher = "test-cipher-" + token;
        prefs.edit()
                .putString("token", fakeCipher)
                .putString("gatewayUrl", gatewayUrl)
                .putString("deviceId", "dev-up-test-1")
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

    private static void resetPushManagerSingleton() throws Exception {
        Field instanceField = PushManager.class.getDeclaredField("sInstance");
        instanceField.setAccessible(true);
        instanceField.set(null, null);
    }

    private String gatewayBaseUrl() {
        return mockServer.url("").toString().replaceAll("/+$", "");
    }

    private Intent buildMessageIntent(String token, String id) throws Exception {
        String payload = new JSONObject()
                .put("id", id)
                .put("type", "reply")
                .put("agentId", "main")
                .put("title", "RokBot")
                .put("body", "Message " + id)
                .toString();
        Intent intent = new Intent(UnifiedPushReceiver.ACTION_MESSAGE);
        if (token != null) {
            intent.putExtra("token", token);
        }
        intent.putExtra("bytesMessage", payload.getBytes(StandardCharsets.UTF_8));
        return intent;
    }

    @Test
    public void forgedActionMessage_missingOrWrongToken_isRejectedWithoutNotificationOrHostCall() throws Exception {
        seedPairedCredentials(gatewayBaseUrl());
        Storage.setPushProvider(context, "unifiedpush");
        String expectedToken = Storage.getOrCreateUnifiedPushInstance(context);

        receiver.onReceive(context, buildMessageIntent(null, "forged-missing"));
        receiver.onReceive(context, buildMessageIntent("   ", "forged-blank"));
        receiver.onReceive(context, buildMessageIntent(expectedToken + "-forged", "forged-wrong"));

        Thread.sleep(150);
        assertTrue(Shadows.shadowOf(notificationManager).getAllNotifications().isEmpty());
        assertNull(Storage.getRawPref(context, "seenNotificationIds"));
        assertEquals(0, mockServer.getRequestCount());
    }

    @Test
    public void forgedActionMessage_whenProviderNotUnifiedPush_isRejectedAndDoesNotCreateInstance() throws Exception {
        seedPairedCredentials(gatewayBaseUrl());
        // Fresh non-UnifiedPush install: no unifiedPushInstance exists yet
        Storage.setPushProvider(context, "none");

        receiver.onReceive(context, buildMessageIntent("any-token", "forged-none"));
        Thread.sleep(150);
        assertTrue(Shadows.shadowOf(notificationManager).getAllNotifications().isEmpty());
        assertNull("Non-UnifiedPush check must not create unifiedPushInstance", Storage.getRawPref(context, "unifiedPushInstance"));
        assertNull(Storage.getRawPref(context, "seenNotificationIds"));
        assertEquals(0, mockServer.getRequestCount());

        // Even when an old unifiedPushInstance exists in prefs, inactive provider must reject valid token
        String staleToken = Storage.getOrCreateUnifiedPushInstance(context);
        Storage.setPushProvider(context, "fcm");
        receiver.onReceive(context, buildMessageIntent(staleToken, "forged-fcm-stale"));
        Thread.sleep(150);
        assertTrue(Shadows.shadowOf(notificationManager).getAllNotifications().isEmpty());
        assertNull(Storage.getRawPref(context, "seenNotificationIds"));
        assertEquals(0, mockServer.getRequestCount());
    }

    @Test
    public void forgedActionRegistrationFailed_missingWrongTokenOrInactiveProvider_doesNotMutateStateOrCallHost() throws Exception {
        seedPairedCredentials(gatewayBaseUrl());
        Storage.setPushProvider(context, "unifiedpush");
        String expectedToken = Storage.getOrCreateUnifiedPushInstance(context);

        Intent missingToken = new Intent(UnifiedPushReceiver.ACTION_REGISTRATION_FAILED)
                .putExtra("message", "Forged failure 1");
        Intent wrongToken = new Intent(UnifiedPushReceiver.ACTION_REGISTRATION_FAILED)
                .putExtra("token", "wrong-token")
                .putExtra("message", "Forged failure 2");

        receiver.onReceive(context, missingToken);
        receiver.onReceive(context, wrongToken);
        Thread.sleep(150);
        assertNull(Storage.getRegistrationError(context));
        assertEquals(0, mockServer.getRequestCount());

        // Switch provider away from UnifiedPush; even matching token or direct PushManager call must be rejected
        Storage.setPushProvider(context, "fcm");
        Intent inactiveProvider = new Intent(UnifiedPushReceiver.ACTION_REGISTRATION_FAILED)
                .putExtra("token", expectedToken)
                .putExtra("message", "Forged failure 3");
        receiver.onReceive(context, inactiveProvider);
        PushManager.getInstance(context).onUnifiedPushFailed("Forged direct failure");

        Thread.sleep(150);
        assertNull(Storage.getRegistrationError(context));
        assertEquals(0, mockServer.getRequestCount());
    }

    @Test
    public void forgedEndpointAndUnregistered_rejectedWhenUnauthorized() throws Exception {
        seedPairedCredentials(gatewayBaseUrl());
        Storage.setPushProvider(context, "unifiedpush");
        String expectedToken = Storage.getOrCreateUnifiedPushInstance(context);
        Storage.setUnifiedPushEndpoint(context, "https://push.example/existing");

        receiver.onReceive(context, new Intent(UnifiedPushReceiver.ACTION_NEW_ENDPOINT)
                .putExtra("token", "bad-token")
                .putExtra("endpoint", "https://evil.example/ep"));
        receiver.onReceive(context, new Intent(UnifiedPushReceiver.ACTION_UNREGISTERED)
                .putExtra("token", "bad-token"));

        Storage.setPushProvider(context, "ntfy");
        receiver.onReceive(context, new Intent(UnifiedPushReceiver.ACTION_UNREGISTERED)
                .putExtra("token", expectedToken));

        Thread.sleep(150);
        assertEquals("https://push.example/existing", Storage.getUnifiedPushEndpoint(context));
        assertEquals("ntfy", Storage.getPushProvider(context));
        assertEquals(0, mockServer.getRequestCount());
    }

    @Test
    public void legitimateActionMessage_withUnifiedPushActiveAndMatchingToken_deliversNotification() throws Exception {
        seedPairedCredentials(gatewayBaseUrl());
        mockServer.enqueue(new MockResponse().setResponseCode(200).setBody("{\"agents\":[]}"));
        Storage.setPushProvider(context, "unifiedpush");
        String expectedToken = Storage.getOrCreateUnifiedPushInstance(context);

        receiver.onReceive(context, buildMessageIntent(" " + expectedToken + " ", "legit-msg-1"));

        long deadline = System.currentTimeMillis() + 3_000L;
        while (Shadows.shadowOf(notificationManager).getAllNotifications().isEmpty()
                && System.currentTimeMillis() < deadline) {
            Shadows.shadowOf(Looper.getMainLooper()).idle();
            Thread.sleep(15);
        }
        Shadows.shadowOf(Looper.getMainLooper()).idle();

        String seenRaw = Storage.getRawPref(context, "seenNotificationIds");
        assertNotNull(seenRaw);
        assertTrue(seenRaw.contains("legit-msg-1"));
        assertEquals(1, Shadows.shadowOf(notificationManager).getAllNotifications().size());
    }

    @Test
    public void legitimateActionRegistrationFailed_withUnifiedPushActiveAndMatchingToken_recordsErrorAndNotifiesHost() throws Exception {
        seedPairedCredentials(gatewayBaseUrl());
        mockServer.enqueue(new MockResponse().setResponseCode(200).setBody("{\"ok\":true}"));

        Storage.setPushProvider(context, "unifiedpush");
        String expectedToken = Storage.getOrCreateUnifiedPushInstance(context);

        Intent legitFailed = new Intent(UnifiedPushReceiver.ACTION_REGISTRATION_FAILED)
                .putExtra("token", expectedToken)
                .putExtra("message", "Distributor unavailable");
        receiver.onReceive(context, legitFailed);

        assertEquals("Distributor unavailable", Storage.getRegistrationError(context));

        RecordedRequest req = mockServer.takeRequest(3, TimeUnit.SECONDS);
        assertNotNull("Expected PUT /local/device request on legitimate registration failure", req);
        assertEquals("PUT", req.getMethod());
        assertEquals("/local/device", req.getPath());
        JSONObject body = new JSONObject(req.getBody().readUtf8());
        assertEquals("Distributor unavailable", body.getJSONObject("push").getString("registrationError"));
    }

    @Test
    public void legitimateActionNewEndpoint_withUnifiedPushActiveAndMatchingToken_updatesEndpointAndSyncsHost() throws Exception {
        seedPairedCredentials(gatewayBaseUrl());
        mockServer.enqueue(new MockResponse().setResponseCode(200).setBody("{\"ok\":true}"));

        Storage.setPushProvider(context, "unifiedpush");
        String expectedToken = Storage.getOrCreateUnifiedPushInstance(context);

        Intent legitEndpoint = new Intent(UnifiedPushReceiver.ACTION_NEW_ENDPOINT)
                .putExtra("token", expectedToken)
                .putExtra("endpoint", "https://push.example/up/abc");
        receiver.onReceive(context, legitEndpoint);

        assertEquals("https://push.example/up/abc", Storage.getUnifiedPushEndpoint(context));

        RecordedRequest req = mockServer.takeRequest(3, TimeUnit.SECONDS);
        assertNotNull("Expected PUT /local/device sync on legitimate NEW_ENDPOINT", req);
        assertEquals("PUT", req.getMethod());
        assertEquals("/local/device", req.getPath());
        JSONObject body = new JSONObject(req.getBody().readUtf8());
        assertEquals("unifiedpush", body.getJSONObject("push").getString("provider"));
        assertEquals("https://push.example/up/abc", body.getJSONObject("push").getString("endpoint"));
    }
}
