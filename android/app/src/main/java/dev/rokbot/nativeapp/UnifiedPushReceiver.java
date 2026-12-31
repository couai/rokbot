package dev.rokbot.nativeapp;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import org.json.JSONObject;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;

public class UnifiedPushReceiver extends BroadcastReceiver {
    public static final String ACTION_MESSAGE = "org.unifiedpush.android.connector.MESSAGE";
    public static final String ACTION_NEW_ENDPOINT = "org.unifiedpush.android.connector.NEW_ENDPOINT";
    public static final String ACTION_UNREGISTERED = "org.unifiedpush.android.connector.UNREGISTERED";
    public static final String ACTION_REGISTRATION_FAILED = "org.unifiedpush.android.connector.REGISTRATION_FAILED";

    /**
     * Verifies both that UnifiedPush is the active push provider and that the broadcast's
     * instance token matches the stored UnifiedPush instance token in constant time without
     * generating a fresh instance token as a side effect.
     */
    static boolean isAuthorizedUnifiedPushBroadcast(Context context, String token) {
        if (context == null || !"unifiedpush".equals(Storage.getPushProvider(context))) {
            return false;
        }
        if (token == null) {
            return false;
        }
        String trimmedToken = token.trim();
        if (trimmedToken.isEmpty()) {
            return false;
        }
        String expectedToken = Storage.getRawPref(context, "unifiedPushInstance");
        if (expectedToken == null || expectedToken.isEmpty()) {
            return false;
        }
        return MessageDigest.isEqual(
            expectedToken.getBytes(StandardCharsets.UTF_8),
            trimmedToken.getBytes(StandardCharsets.UTF_8)
        );
    }

    @Override
    public void onReceive(Context context, Intent intent) {
        if (context == null || intent == null || intent.getAction() == null) return;
        String action = intent.getAction();
        if (!ACTION_NEW_ENDPOINT.equals(action)
                && !ACTION_UNREGISTERED.equals(action)
                && !ACTION_REGISTRATION_FAILED.equals(action)
                && !ACTION_MESSAGE.equals(action)) {
            return;
        }
        String token = intent.getStringExtra("token");
        if (!isAuthorizedUnifiedPushBroadcast(context, token)) {
            return;
        }
        Storage.init(context);
        String cleanToken = token.trim();

        if (ACTION_NEW_ENDPOINT.equals(action)) {
            String endpoint = intent.getStringExtra("endpoint");
            if (endpoint != null && !endpoint.trim().isEmpty()) {
                PushManager.getInstance(context).onUnifiedPushEndpoint(endpoint.trim(), cleanToken);
            }
        } else if (ACTION_UNREGISTERED.equals(action)) {
            PushManager.getInstance(context).onUnifiedPushUnregistered(cleanToken);
        } else if (ACTION_REGISTRATION_FAILED.equals(action)) {
            String message = intent.getStringExtra("message");
            PushManager.getInstance(context).onUnifiedPushFailed(message);
        } else if (ACTION_MESSAGE.equals(action)) {
            byte[] bytesMsg = intent.getByteArrayExtra("bytesMessage");
            String raw = (bytesMsg != null && bytesMsg.length > 0)
                ? new String(bytesMsg, StandardCharsets.UTF_8)
                : intent.getStringExtra("message");
            if (raw == null || raw.isEmpty()) return;
            PendingResult pending = goAsync();
            new Thread(() -> {
                try {
                    JSONObject parsed = new JSONObject(raw);
                    String deviceId = Storage.getDeviceId(context);
                    if (deviceId != null) {
                        NotificationService.deliverIncoming(context, deviceId, parsed, null, false);
                    }
                    try {
                        dev.rokbot.app.widget.WidgetDeckRefreshScheduler.enqueueImmediateRefresh(context, "push");
                    } catch (Throwable ignored) {}
                } catch (Throwable ignored) {
                    NotificationService.poke(context);
                } finally {
                    if (pending != null) {
                        pending.finish();
                    }
                }
            }).start();
        }
    }
}
