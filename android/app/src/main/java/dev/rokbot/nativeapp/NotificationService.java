package dev.rokbot.nativeapp;

import android.app.KeyguardManager;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.content.FileProvider;
import androidx.core.graphics.drawable.IconCompat;
import dev.rokbot.app.R;
import dev.rokbot.app.util.NotificationMarkdownFormatter;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Path;
import android.graphics.PorterDuff;
import android.graphics.PorterDuffXfermode;
import android.graphics.RectF;
import android.graphics.drawable.Icon;
import android.media.AudioAttributes;
import android.media.RingtoneManager;
import android.net.Uri;
import android.os.Build;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.Closeable;
import java.io.File;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.RejectedExecutionHandler;
import java.util.concurrent.ThreadPoolExecutor;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

public class NotificationService extends Service {
    private static final String TAG = "RokBotNotify";
    public static final String CHANNEL_MESSAGES = "messages";
    public static final String CHANNEL_ATTENTION = "attention";
    public static final String CHANNEL_CONNECTION = "connection";
    public static final String CHANNEL_VOICE_CALL = "voice_call_v2";
    public static final String CHANNEL_VOICE_CALL_FOREGROUND = "voice_call_fg_v1";
    public static final String CHANNEL_INCOMING_CALL = "incoming_call_v1";
    public static final int ID_INCOMING_CALL = 9004;
    public static final String ACTION_DECLINE_INCOMING_CALL = "dev.rokbot.nativeapp.DECLINE_INCOMING_CALL";
    public static final String EXTRA_CALL_ID = "incoming_call_id";
    public static final String EXTRA_AGENT_ID = "incoming_call_agent_id";
    public static final String EXTRA_AGENT_NAME = "incoming_call_agent_name";
    public static final String EXTRA_AGENT_TITLE = "incoming_call_agent_title";
    public static final String EXTRA_REASON = "incoming_call_reason";
    public static final String EXTRA_URGENT = "incoming_call_urgent";
    public static final String EXTRA_EXPIRES_AT_MS = "incoming_call_expires_at_ms";
    public static final String EXTRA_AVATAR_COLOR = "incoming_call_avatar_color";
    public static final String EXTRA_AVATAR_SHAPE = "incoming_call_avatar_shape";
    public static final String EXTRA_AVATAR_STYLE = "incoming_call_avatar_style";
    public static final String EXTRA_AVATAR_URL = "incoming_call_avatar_url";
    public static final String EXTRA_INTERNAL_CALL_PROOF = "rokbot_internal_call_proof";
    private static final String INTERNAL_AUTH_PREFS = "dev.rokbot.nativeapp.internal_intent_auth";
    private static final String PREF_INTERNAL_HMAC_KEY = "hmac_key_b64";
    private static volatile byte[] sInternalHmacKey;
    private static final String PREF_PLAY_SOUND = "play_notification_sound";
    private static final String PREF_SOUND_KEY = "notification_sound_key";
    public static final String PREF_CUSTOM_SOUND_PATH = "custom_notification_sound_path";
    public static final String PREF_CUSTOM_SOUND_NAME = "custom_notification_sound_name";
    public static final String PREF_CUSTOM_SOUND_REV = "custom_notification_sound_rev";
    public static final String SOUND_KEY_CUSTOM = "custom";
    private static final String DEFAULT_SOUND_KEY = "ping_1_open_blip";
    private static final String CHANNEL_VERSION = "v3";
    private static final String[] BUILTIN_SOUND_KEYS = {
        "ping_1_open_blip",
        "ping_2_tick",
        "ping_3_double_tick",
        "ping_4_chime_a",
        "ping_5_chime_b"
    };
    public static final int ID_CONNECTION = 9001;
    private static final int ID_EXPIRED = 9002;
    private static final String ACTION_ENSURE = "dev.rokbot.nativeapp.ENSURE_NOTIFICATIONS";
    private static final String ACTION_RESTART = "dev.rokbot.nativeapp.RESTART_NOTIFICATIONS";
    private static final String ACTION_SYNC_FOREGROUND = "dev.rokbot.nativeapp.SYNC_FOREGROUND";

    private static volatile NotificationService sActiveService;

    private static final Object sPresenceLock = new Object();
    private static volatile long sPresenceToken = 0L;
    private static volatile boolean sPresenceForeground = false;
    private static volatile Closeable sPresenceStream;
    private static Thread sPresenceWorker;

    private static final ExecutorService sDisconnectExecutor = Executors.newCachedThreadPool(r -> {
        Thread t = new Thread(r, "rokbot-sse-close");
        t.setDaemon(true);
        return t;
    });

    private final Object mLock = new Object();
    private volatile boolean mDestroyed = false;
    private volatile long mRunToken = 0L;
    private volatile boolean mDesiredForeground = false;
    private volatile boolean mLastForegroundSent = false;
    private volatile Closeable mActiveStream;
    private Thread mWorker;

    private static void closeStreamAsync(final Closeable stream) {
        if (stream == null) return;
        try {
            sDisconnectExecutor.execute(() -> {
                try {
                    stream.close();
                } catch (Throwable ignored) {}
            });
        } catch (Throwable ignored) {
            try { stream.close(); } catch (Throwable ignored2) {}
        }
    }

    public static String normalizeSoundKey(String raw) {
        if (raw == null) return DEFAULT_SOUND_KEY;
        String norm = raw.trim().toLowerCase(java.util.Locale.US).replace('-', '_');
        switch (norm) {
            case "ping_1_open_blip":
            case "1_open_blip":
                return "ping_1_open_blip";
            case "ping_2_tick":
            case "2_tick":
                return "ping_2_tick";
            case "ping_3_double_tick":
            case "3_double_tick":
                return "ping_3_double_tick";
            case "ping_4_chime_a":
            case "4_chime_a":
                return "ping_4_chime_a";
            case "ping_5_chime_b":
            case "5_chime_b":
                return "ping_5_chime_b";
            case "custom":
                return SOUND_KEY_CUSTOM;
            default:
                return DEFAULT_SOUND_KEY;
        }
    }

    public static File getCustomSoundFile(Context context) {
        if (context == null) return null;
        try {
            String rawPath = Storage.getStringPref(context, PREF_CUSTOM_SOUND_PATH, "");
            if (rawPath == null || rawPath.isEmpty()) return null;
            File dir = new File(context.getFilesDir(), "notification_sounds");
            File file = new File(rawPath);
            if (!file.exists() || !file.isFile() || !file.canRead() || file.length() <= 0L) {
                return null;
            }
            String dirCanon = dir.getCanonicalPath();
            String fileCanon = file.getCanonicalPath();
            if (!fileCanon.startsWith(dirCanon + File.separator)) {
                return null;
            }
            return file;
        } catch (Throwable ignored) {
            return null;
        }
    }

    public static boolean isNotificationSoundEnabled(Context context) {
        if (context == null) return true;
        try {
            return !"0".equals(Storage.getStringPref(context, PREF_PLAY_SOUND, "1"));
        } catch (Throwable ignored) {
            return true;
        }
    }

    private static String sanitizeChannelRev(String raw) {
        if (raw == null || raw.isEmpty()) return "1";
        String cleaned = raw.replaceAll("[^a-zA-Z0-9_]", "");
        return cleaned.isEmpty() ? "1" : cleaned;
    }

    public static String activeChannelId(Context context, boolean attention) {
        String base = attention ? CHANNEL_ATTENTION : CHANNEL_MESSAGES;
        if (!isNotificationSoundEnabled(context)) {
            return base + "_" + CHANNEL_VERSION + "_silent";
        }
        String key = normalizeSoundKey(Storage.getStringPref(context, PREF_SOUND_KEY, DEFAULT_SOUND_KEY));
        if (SOUND_KEY_CUSTOM.equals(key)) {
            if (getCustomSoundFile(context) != null) {
                String rev = sanitizeChannelRev(Storage.getStringPref(context, PREF_CUSTOM_SOUND_REV, "1"));
                return base + "_" + CHANNEL_VERSION + "_custom_" + rev;
            }
            key = DEFAULT_SOUND_KEY;
        }
        return base + "_" + CHANNEL_VERSION + "_" + key;
    }

    private static Uri resolveBuiltinSoundUri(Context context, String soundKey) {
        String resName = normalizeSoundKey(soundKey);
        if (SOUND_KEY_CUSTOM.equals(resName)) resName = DEFAULT_SOUND_KEY;
        int resId;
        switch (resName) {
            case "ping_1_open_blip":
                resId = R.raw.ping_1_open_blip;
                break;
            case "ping_2_tick":
                resId = R.raw.ping_2_tick;
                break;
            case "ping_3_double_tick":
                resId = R.raw.ping_3_double_tick;
                break;
            case "ping_4_chime_a":
                resId = R.raw.ping_4_chime_a;
                break;
            case "ping_5_chime_b":
                resId = R.raw.ping_5_chime_b;
                break;
            default:
                resId = context.getResources().getIdentifier(resName, "raw", context.getPackageName());
                break;
        }
        if (resId == 0) return null;
        return Uri.parse(ContentResolver.SCHEME_ANDROID_RESOURCE + "://" + context.getPackageName() + "/" + resId);
    }

    private static Uri resolveSoundUri(Context context, String soundKey) {
        if (context == null) return null;
        String norm = normalizeSoundKey(soundKey);
        if (SOUND_KEY_CUSTOM.equals(norm)) {
            File customFile = getCustomSoundFile(context);
            if (customFile != null) {
                try {
                    String authority = context.getPackageName() + ".fileprovider";
                    Uri uri = FileProvider.getUriForFile(context, authority, customFile);
                    try {
                        context.grantUriPermission("com.android.systemui", uri, Intent.FLAG_GRANT_READ_URI_PERMISSION);
                    } catch (Throwable ignored) {}
                    return uri;
                } catch (Throwable t) {
                    Log.w(TAG, "Failed to expose custom notification sound, falling back to default", t);
                }
            }
            return resolveBuiltinSoundUri(context, DEFAULT_SOUND_KEY);
        }
        return resolveBuiltinSoundUri(context, norm);
    }

    static boolean isStaleManagedChannel(String id, String activeMsgId, String activeAttId) {
        if (id == null || id.isEmpty()) return false;
        if ("voice_call".equals(id)) return true;
        if ((CHANNEL_MESSAGES.equals(id) || id.startsWith(CHANNEL_MESSAGES + "_"))
                && !id.equals(activeMsgId)) {
            return true;
        }
        if ((CHANNEL_ATTENTION.equals(id) || id.startsWith(CHANNEL_ATTENTION + "_"))
                && !id.equals(activeAttId)) {
            return true;
        }
        return false;
    }

    private static void deleteLegacyChannels(NotificationManager nm, String activeMsgId, String activeAttId) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O || nm == null) return;
        List<NotificationChannel> existing = null;
        boolean queried = false;
        try {
            existing = nm.getNotificationChannels();
            queried = true;
        } catch (Throwable ignored) {}

        if (queried && existing != null) {
            for (NotificationChannel ch : existing) {
                if (ch == null) continue;
                String id = ch.getId();
                if (isStaleManagedChannel(id, activeMsgId, activeAttId)) {
                    try { nm.deleteNotificationChannel(id); } catch (Throwable ignored) {}
                }
            }
            return;
        }

        String[] legacyStatic = {
            CHANNEL_MESSAGES,
            CHANNEL_ATTENTION,
            CHANNEL_MESSAGES + "_silent",
            CHANNEL_ATTENTION + "_silent",
            CHANNEL_MESSAGES + "_v2_silent",
            CHANNEL_ATTENTION + "_v2_silent",
            CHANNEL_MESSAGES + "_" + CHANNEL_VERSION + "_silent",
            CHANNEL_ATTENTION + "_" + CHANNEL_VERSION + "_silent",
            "voice_call"
        };
        for (String id : legacyStatic) {
            if (isStaleManagedChannel(id, activeMsgId, activeAttId)) {
                try { nm.deleteNotificationChannel(id); } catch (Throwable ignored) {}
            }
        }
        for (String key : BUILTIN_SOUND_KEYS) {
            String[] candidates = {
                CHANNEL_MESSAGES + "_" + key,
                CHANNEL_ATTENTION + "_" + key,
                CHANNEL_MESSAGES + "_v2_" + key,
                CHANNEL_ATTENTION + "_v2_" + key,
                CHANNEL_MESSAGES + "_" + CHANNEL_VERSION + "_" + key,
                CHANNEL_ATTENTION + "_" + CHANNEL_VERSION + "_" + key
            };
            for (String id : candidates) {
                if (isStaleManagedChannel(id, activeMsgId, activeAttId)) {
                    try { nm.deleteNotificationChannel(id); } catch (Throwable ignored) {}
                }
            }
        }
    }

    public static boolean isMessageChannelAlerting(Context context) {
        if (context == null) return false;
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm == null) return false;
            if (!nm.areNotificationsEnabled()) return false;
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                String id = activeChannelId(context, false);
                NotificationChannel ch = nm.getNotificationChannel(id);
                if (ch == null) return true;
                return ch.getImportance() >= NotificationManager.IMPORTANCE_HIGH;
            }
            return true;
        } catch (Throwable ignored) {
            return false;
        }
    }

    public static void openMessageChannelSettings(Context context) {
        if (context == null) return;
        Intent intent;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            intent = new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName())
                .putExtra(Settings.EXTRA_CHANNEL_ID, activeChannelId(context, false));
        } else {
            intent = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
        }
        if (!(context instanceof android.app.Activity)) {
            intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        }
        try {
            context.startActivity(intent);
        } catch (Throwable ignored) {
            try {
                Intent fallback = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                    .putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName());
                if (!(context instanceof android.app.Activity)) {
                    fallback.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                }
                context.startActivity(fallback);
            } catch (Throwable ignored2) {}
        }
    }

    private static final Object sChannelsLock = new Object();
    private static volatile String sLastChannelConfigSignature = null;

    public static void createChannels(Context context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm == null) return;

            boolean playSound = isNotificationSoundEnabled(context);
            String soundKey = normalizeSoundKey(Storage.getStringPref(context, PREF_SOUND_KEY, DEFAULT_SOUND_KEY));
            String msgChannelId = activeChannelId(context, false);
            String attChannelId = activeChannelId(context, true);
            String customPath = SOUND_KEY_CUSTOM.equals(soundKey)
                    ? Storage.getStringPref(context, PREF_CUSTOM_SOUND_PATH, "")
                    : "";
            String configSig = msgChannelId + "|" + attChannelId + "|" + playSound + "|" + soundKey
                    + "|" + customPath + "|" + Localize.getEffectiveLocaleCode(context);

            synchronized (sChannelsLock) {
                if (configSig.equals(sLastChannelConfigSignature)
                        && nm.getNotificationChannel(msgChannelId) != null
                        && nm.getNotificationChannel(attChannelId) != null
                        && nm.getNotificationChannel(CHANNEL_CONNECTION) != null
                        && nm.getNotificationChannel(CHANNEL_VOICE_CALL) != null
                        && nm.getNotificationChannel(CHANNEL_VOICE_CALL_FOREGROUND) != null
                        && nm.getNotificationChannel(CHANNEL_INCOMING_CALL) != null) {
                    return;
                }

                Uri soundUri = playSound ? resolveSoundUri(context, soundKey) : null;
                AudioAttributes audioAttrs = new AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                        .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                        .build();

                deleteLegacyChannels(nm, msgChannelId, attChannelId);

            NotificationChannel msgChannel = new NotificationChannel(
                msgChannelId,
                Localize.t(context, "RokBot 消息", "RokBot Messages"),
                NotificationManager.IMPORTANCE_HIGH);
            msgChannel.setDescription(Localize.t(context, "接收 Bot 回复与任务完成通知", "Incoming Bot messages and task completion notifications"));
            msgChannel.enableVibration(true);
            msgChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            if (playSound && soundUri != null) {
                msgChannel.setSound(soundUri, audioAttrs);
            } else if (!playSound) {
                msgChannel.setSound(null, null);
            }

            NotificationChannel attentionChannel = new NotificationChannel(
                attChannelId,
                Localize.t(context, "RokBot 需要确认", "RokBot Attention"),
                NotificationManager.IMPORTANCE_HIGH);
            attentionChannel.setDescription(Localize.t(context, "需要您立即确认的审批与提醒", "Approvals and alerts requiring immediate attention"));
            attentionChannel.enableVibration(true);
            attentionChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            if (playSound && soundUri != null) {
                attentionChannel.setSound(soundUri, audioAttrs);
            } else if (!playSound) {
                attentionChannel.setSound(null, null);
            }

            NotificationChannel svcChannel = new NotificationChannel(
                CHANNEL_CONNECTION,
                Localize.t(context, "RokBot Host 连接", "RokBot Host Connection"),
                NotificationManager.IMPORTANCE_MIN);
            svcChannel.setDescription(Localize.t(context, "保持与 Host 的后台实时通知连接", "Keeps background notification stream connected to your Host"));
            svcChannel.setShowBadge(false);

            NotificationChannel voiceCallChannel = new NotificationChannel(
                CHANNEL_VOICE_CALL,
                Localize.t(context, "RokBot 语音通话", "RokBot Voice Call"),
                NotificationManager.IMPORTANCE_DEFAULT);
            voiceCallChannel.setDescription(Localize.t(context, "进行中的语音通话控制与灵动胶囊", "Ongoing voice call controls and live capsule"));
            voiceCallChannel.setSound(null, null);
            voiceCallChannel.enableVibration(false);
            voiceCallChannel.setShowBadge(false);
            voiceCallChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);

            NotificationChannel voiceCallFgChannel = new NotificationChannel(
                CHANNEL_VOICE_CALL_FOREGROUND,
                Localize.t(context, "RokBot 语音通话（前台静音）", "RokBot Voice Call (In-App)"),
                NotificationManager.IMPORTANCE_LOW);
            voiceCallFgChannel.setDescription(Localize.t(context, "在 App 内通话界面可见时保持麦克风服务运行且不弹出横幅", "Keeps microphone service alive without banner while in-app call UI is visible"));
            voiceCallFgChannel.setSound(null, null);
            voiceCallFgChannel.enableVibration(false);
            voiceCallFgChannel.setShowBadge(false);
            voiceCallFgChannel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);

            NotificationChannel incomingCallChannel = new NotificationChannel(
                CHANNEL_INCOMING_CALL,
                Localize.t(context, "RokBot 语音来电", "RokBot Incoming Calls"),
                NotificationManager.IMPORTANCE_HIGH);
            incomingCallChannel.setDescription(Localize.t(context, "Bot 主动发起的语音来电提醒", "Proactive incoming voice calls from your Bots"));
            Uri ringtoneUri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_RINGTONE);
            AudioAttributes ringAttrs = new AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build();
            if (ringtoneUri != null) {
                incomingCallChannel.setSound(ringtoneUri, ringAttrs);
            }
            incomingCallChannel.enableVibration(true);
            incomingCallChannel.setVibrationPattern(new long[]{0, 500, 1000});
            incomingCallChannel.setLockscreenVisibility(Notification.VISIBILITY_PUBLIC);
            try { incomingCallChannel.setBypassDnd(true); } catch (Throwable ignored) {}

            nm.createNotificationChannel(msgChannel);
            nm.createNotificationChannel(attentionChannel);
            nm.createNotificationChannel(svcChannel);
            nm.createNotificationChannel(voiceCallChannel);
            nm.createNotificationChannel(voiceCallFgChannel);
            nm.createNotificationChannel(incomingCallChannel);
            sLastChannelConfigSignature = configSig;
            }
        }
    }

    public static void cancelIncomingCallNotification(Context context) {
        if (context == null) return;
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) nm.cancel(ID_INCOMING_CALL);
        } catch (Throwable ignored) {}
    }

    public static class IncomingCallActionReceiver extends BroadcastReceiver {
        private static final ExecutorService DECLINE_EXECUTOR = createDeclineExecutor();

        private static final class FinishOnce {
            private final PendingResult pending;
            private final AtomicBoolean finished = new AtomicBoolean(false);

            FinishOnce(PendingResult pending) {
                this.pending = pending;
            }

            void finish() {
                if (pending != null && finished.compareAndSet(false, true)) {
                    try {
                        pending.finish();
                    } catch (Throwable ignored) {}
                }
            }
        }

        public static final class PendingFinishRunnable implements Runnable {
            private final FinishOnce finishOnce;
            private final Runnable delegate;

            public PendingFinishRunnable(PendingResult pending, Runnable delegate) {
                this.finishOnce = new FinishOnce(pending);
                this.delegate = delegate;
            }

            public void finishPending() {
                finishOnce.finish();
            }

            @Override
            public void run() {
                try {
                    delegate.run();
                } finally {
                    finishOnce.finish();
                }
            }
        }

        static RejectedExecutionHandler newDiscardOldestFinishingHandler() {
            final ThreadLocal<Boolean> reentering = new ThreadLocal<>();
            return (r, executor) -> {
                if (executor.isShutdown() || Boolean.TRUE.equals(reentering.get())) {
                    if (r instanceof PendingFinishRunnable) {
                        ((PendingFinishRunnable) r).finishPending();
                    }
                    return;
                }
                Runnable discarded = executor.getQueue().poll();
                if (discarded instanceof PendingFinishRunnable) {
                    ((PendingFinishRunnable) discarded).finishPending();
                }
                reentering.set(Boolean.TRUE);
                try {
                    executor.execute(r);
                } catch (Throwable t) {
                    if (r instanceof PendingFinishRunnable) {
                        ((PendingFinishRunnable) r).finishPending();
                    }
                } finally {
                    reentering.remove();
                }
            };
        }

        public static ThreadPoolExecutor createDeclineExecutor(int corePoolSize, int maxPoolSize, int queueCapacity) {
            ThreadPoolExecutor exec = new ThreadPoolExecutor(
                    corePoolSize,
                    maxPoolSize,
                    30L,
                    TimeUnit.SECONDS,
                    new LinkedBlockingQueue<>(queueCapacity),
                    r -> {
                        Thread t = new Thread(r, "rokbot-call-decline");
                        t.setDaemon(true);
                        return t;
                    },
                    newDiscardOldestFinishingHandler()
            );
            exec.allowCoreThreadTimeOut(true);
            return exec;
        }

        private static ExecutorService createDeclineExecutor() {
            return createDeclineExecutor(1, 2, 16);
        }

        @Override
        public void onReceive(Context context, Intent intent) {
            if (context == null || intent == null || !ACTION_DECLINE_INCOMING_CALL.equals(intent.getAction())) return;
            final String callId = intent.getStringExtra(EXTRA_CALL_ID);
            final Context appCtx = context.getApplicationContext() != null
                    ? context.getApplicationContext()
                    : context;
            cancelIncomingCallNotification(appCtx);
            if (callId == null || callId.trim().isEmpty()) return;
            final PendingResult pending = goAsync();
            PendingFinishRunnable task = new PendingFinishRunnable(pending, () -> {
                try {
                    HostApiClient.respondIncomingCall(appCtx, callId.trim(), "decline");
                } catch (Throwable t) {
                    Log.w(TAG, "Failed to decline incoming call " + callId + ": " + t.getMessage());
                }
            });
            try {
                DECLINE_EXECUTOR.execute(task);
            } catch (Throwable t) {
                task.finishPending();
            }
        }
    }

    public static boolean isRunning() {
        NotificationService svc = sActiveService;
        return svc != null && !svc.mDestroyed && svc.isWorkerAlive();
    }

    static boolean shouldRestartForForegroundChange(
            boolean lastDesiredForeground,
            boolean lastSentForeground,
            boolean targetForeground,
            boolean workerAlive) {
        return !workerAlive || lastDesiredForeground != targetForeground || lastSentForeground != targetForeground;
    }

    public static void syncFromBoot(Context context, boolean fromBoot) {
        syncFromBoot(context, fromBoot, null);
    }

    public static void syncFromBoot(Context context, boolean fromBoot, Runnable onComplete) {
        if (context == null) {
            if (onComplete != null) onComplete.run();
            return;
        }
        // FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING is permitted from BOOT_COMPLETED on Android 15+.
        boolean handedOff = false;
        try {
            sync(context, false);
            if (fromBoot && Storage.isPaired(context)) {
                PushManager.getInstance(context).syncDeviceAsync(AppContextHolder.isForeground(), true, onComplete);
                handedOff = true;
            }
        } finally {
            if (!handedOff && onComplete != null) onComplete.run();
        }
    }

    public static void sync(Context context) {
        sync(context, false);
    }

    public static void sync(Context context, boolean forceRestart) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        Intent intent = new Intent(appCtx, NotificationService.class);
        boolean paired = Storage.isPaired(appCtx);
        boolean bgEnabled = Storage.isBackgroundNotificationsEnabled(appCtx);
        boolean fg = AppContextHolder.isForeground();

        if (paired && bgEnabled) {
            stopForegroundPresenceStream();
            NotificationService svc = sActiveService;
            if (svc != null) {
                if (forceRestart || shouldRestartForForegroundChange(
                        svc.mDesiredForeground, svc.mLastForegroundSent, fg, svc.isWorkerAlive())) {
                    svc.startOrRestartWorker(forceRestart, fg);
                }
                return;
            }
            intent.setAction(forceRestart ? ACTION_RESTART : ACTION_ENSURE);
            try {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    appCtx.startForegroundService(intent);
                } else {
                    appCtx.startService(intent);
                }
            } catch (IllegalStateException | SecurityException e) {
                Log.w(TAG, "Unable to start NotificationService (" + e.getClass().getSimpleName() + "): " + e.getMessage());
                if (fg) {
                    ensureForegroundPresenceStream(appCtx);
                }
            } catch (Throwable t) {
                Log.w(TAG, "Unable to start NotificationService: " + t.getMessage());
                if (fg) {
                    ensureForegroundPresenceStream(appCtx);
                }
            }
        } else if (paired && fg) {
            try { appCtx.stopService(intent); } catch (Throwable ignored) {}
            ensureForegroundPresenceStream(appCtx);
        } else {
            stopForegroundPresenceStream();
            try { appCtx.stopService(intent); } catch (Throwable ignored) {}
        }
    }

    public static void syncForeground(Context context, boolean foreground) {
        if (context == null) return;
        Context appCtx = context.getApplicationContext();
        if (!Storage.isPaired(appCtx)) {
            stopForegroundPresenceStream();
            return;
        }
        if (Storage.isBackgroundNotificationsEnabled(appCtx)) {
            stopForegroundPresenceStream();
            NotificationService svc = sActiveService;
            if (svc != null) {
                if (shouldRestartForForegroundChange(
                        svc.mDesiredForeground, svc.mLastForegroundSent, foreground, svc.isWorkerAlive())) {
                    svc.startOrRestartWorker(true, foreground);
                }
            } else {
                sync(appCtx, foreground);
            }
        } else {
            if (foreground) {
                ensureForegroundPresenceStream(appCtx);
            } else {
                stopForegroundPresenceStream();
            }
        }
    }

    public static void poke(Context context) {
        if (context == null) return;
        NotificationService svc = sActiveService;
        if (svc != null) {
            svc.reconnectNow();
        } else if (Storage.isPaired(context) && !Storage.isBackgroundNotificationsEnabled(context) && AppContextHolder.isForeground()) {
            stopForegroundPresenceStream();
            ensureForegroundPresenceStream(context.getApplicationContext());
        } else {
            sync(context);
        }
    }

    private static void ensureForegroundPresenceStream(Context appCtx) {
        if (appCtx == null || !Storage.isPaired(appCtx) || Storage.isBackgroundNotificationsEnabled(appCtx)
                || !AppContextHolder.isForeground()) {
            return;
        }
        synchronized (sPresenceLock) {
            if (sPresenceWorker != null && sPresenceWorker.isAlive() && sPresenceForeground) {
                return;
            }
            final long token = ++sPresenceToken;
            sPresenceForeground = true;
            closeStreamAsync(sPresenceStream);
            sPresenceStream = null;
            if (sPresenceWorker != null) sPresenceWorker.interrupt();
            sPresenceWorker = new Thread(() -> runForegroundPresenceLoop(appCtx, token), "rokbot-fg-presence-" + token);
            sPresenceWorker.setDaemon(true);
            sPresenceWorker.start();
        }
    }

    private static void stopForegroundPresenceStream() {
        synchronized (sPresenceLock) {
            sPresenceForeground = false;
            sPresenceToken++;
            closeStreamAsync(sPresenceStream);
            sPresenceStream = null;
            if (sPresenceWorker != null) {
                sPresenceWorker.interrupt();
                sPresenceWorker = null;
            }
        }
    }

    private static void runForegroundPresenceLoop(Context appCtx, long myToken) {
        int failures = 0;
        while (myToken == sPresenceToken
                && AppContextHolder.isForeground()
                && Storage.isPaired(appCtx)
                && !Storage.isBackgroundNotificationsEnabled(appCtx)) {
            String token = Storage.getToken(appCtx);
            String deviceId = Storage.getDeviceId(appCtx);
            if (token == null || deviceId == null) break;

            final Closeable[] myStream = new Closeable[1];
            try {
                if (!Storage.isNotificationsSeeded(appCtx)) {
                    JSONArray history = HostApiClient.getNotifications(appCtx);
                    Storage.seedNotifications(appCtx, deviceId, history);
                }
                HostApiClient.openLiveSseStream(
                        appCtx, "/notifications/events",
                        Storage.getNotificationCursor(appCtx), true,
                        () -> myToken == sPresenceToken
                                && AppContextHolder.isForeground()
                                && Storage.isPaired(appCtx)
                                && !Storage.isBackgroundNotificationsEnabled(appCtx),
                        new HostApiClient.SseListener() {
                            @Override
                            public void onOpening(Closeable stream) {
                                synchronized (sPresenceLock) {
                                    if (myToken != sPresenceToken) {
                                        closeStreamAsync(stream);
                                        return;
                                    }
                                    myStream[0] = stream;
                                    sPresenceStream = stream;
                                }
                            }

                            @Override
                            public void onConnected() {
                                if (!AppContextHolder.isForeground() || myToken != sPresenceToken) {
                                    closeStreamAsync(myStream[0]);
                                }
                            }

                            @Override
                            public void onEvent(String id, String event, String data) {
                                if (!"notification".equals(event)) return;
                                try {
                                    JSONObject item = new JSONObject(data);
                                    deliverIncoming(appCtx, deviceId, item, id, true);
                                } catch (Throwable ignored) {}
                            }
                        }
                );
                failures = 0;
            } catch (HostApiClient.ApiException apiEx) {
                if (apiEx.statusCode == 401) break;
            } catch (Throwable ignored) {
                if (myToken != sPresenceToken) break;
            } finally {
                synchronized (sPresenceLock) {
                    if (myStream[0] != null && sPresenceStream == myStream[0]) {
                        sPresenceStream = null;
                    }
                }
            }

            if (myToken != sPresenceToken || !AppContextHolder.isForeground()
                    || Storage.isBackgroundNotificationsEnabled(appCtx)) {
                break;
            }
            long delay = Math.min(1000L << Math.min(failures++, 5), 30000L);
            try {
                Thread.sleep(delay);
            } catch (InterruptedException ie) {
                failures = 0;
            }
        }
        synchronized (sPresenceLock) {
            if (myToken == sPresenceToken && sPresenceStream != null) {
                closeStreamAsync(sPresenceStream);
                sPresenceStream = null;
            }
        }
    }

    public static void cancelAgent(Context context, String agentId) {
        if (agentId == null || agentId.isEmpty()) return;
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (nm != null) nm.cancel(idFor(agentId));
        dev.rokbot.app.live.LiveActivityManager.cancelApprovalForAgent(context, agentId);
    }

    public static void deliverIncoming(Context context, String deviceId, JSONObject item, String explicitId, boolean updateCursor) {
        if (item == null) return;
        String type = UiChrome.jsonStr(item, "type");
        if ("incoming-call".equalsIgnoreCase(type)) {
            String action = UiChrome.jsonStr(item, "action", "ringing");
            if (!"ringing".equalsIgnoreCase(action)) {
                cancelIncomingCallNotification(context);
                return;
            }
            boolean isScreenInteractive = true;
            boolean isLocked = false;
            try {
                PowerManager pm = context.getSystemService(PowerManager.class);
                if (pm != null) isScreenInteractive = pm.isInteractive();
            } catch (Throwable ignored) {}
            try {
                KeyguardManager km = context.getSystemService(KeyguardManager.class);
                if (km != null) isLocked = km.isKeyguardLocked();
            } catch (Throwable ignored) {}
            if (AppContextHolder.isForeground() && isScreenInteractive && !isLocked) {
                return;
            }
            showIncomingCallNotification(context, item);
            return;
        }
        String itemId = (explicitId != null && !explicitId.isEmpty())
            ? explicitId
            : item.optString("notificationId", item.optString("id", ""));
        if (itemId.isEmpty()) return;

        if (!Storage.acceptNotification(context, deviceId, itemId, updateCursor)) {
            return;
        }
        if ("update".equalsIgnoreCase(type)) {
            AppUpdater.onUpdatePushReceived(context, item);
            if (!AppContextHolder.isForeground()) {
                showNotification(context, item);
            }
            return;
        }
        String agentId = item.optString("agentId", "");
        // A new reply of this Bot: its suggestions are out of date (only this Bot's generation moves).
        ComposerSuggestionsOverlay.onAgentReplied(agentId);
        TaskProgressOverlay.onProgressSignal(agentId);
        boolean isTest = "test".equalsIgnoreCase(type);
        boolean viewing = AppContextHolder.isForeground() && agentId.equals(AppContextHolder.getViewingAgentId());
        if ("attention".equalsIgnoreCase(type) && !viewing) {
            dev.rokbot.app.live.LiveActivityManager.onAttentionNotification(
                context,
                agentId,
                UiChrome.jsonStr(item, "title", "RokBot"),
                UiChrome.jsonStr(item, "body", ""),
                UiChrome.jsonStr(item, "deepLink", "")
            );
        }
        if (!viewing || isTest) {
            showNotification(context, item);
        }
        String kind = UiChrome.jsonStr(item, "kind");
        if (!isTest && !agentId.isEmpty()
                && ("reply".equalsIgnoreCase(type) || "attention".equalsIgnoreCase(type)
                || "agent-done".equalsIgnoreCase(kind))) {
            AppContextHolder.onAgentCompletionPush(agentId);
        }
    }

    public static void showIncomingCallNotification(Context context, JSONObject item) {
        createChannels(context);
        String callId = UiChrome.jsonStr(item, "callId");
        String agentId = UiChrome.jsonStr(item, "agentId", "agent-default");
        if (agentId.isEmpty()) agentId = "agent-default";
        if (callId.isEmpty()) callId = "inc-" + System.currentTimeMillis();

        String agentName = UiChrome.jsonStr(item, "agentName");
        if (agentName.isEmpty()) agentName = UiChrome.jsonStr(item, "title", "RokBot");
        if (agentName.isEmpty()) agentName = "RokBot";
        String agentTitle = UiChrome.jsonStr(item, "agentTitle");
        String reason = UiChrome.jsonStr(item, "reason");
        if (reason.isEmpty()) reason = UiChrome.jsonStr(item, "body");
        if (reason.isEmpty()) reason = Localize.t(context, "正在向你发起语音来电", "Incoming voice call");
        boolean urgent = item.optBoolean("urgent", false);
        long expiresAtMs = item.optLong("expiresAtMs", 0L);
        String avatarColor = UiChrome.jsonStr(item, "avatarColor", "#3B82F6");
        String avatarShape = UiChrome.jsonStr(item, "avatarShape", "orb");
        String avatarStyle = UiChrome.jsonStr(item, "avatarStyle", "");
        String avatarUrl = item.isNull("avatarUrl") ? "" : UiChrome.jsonStr(item, "avatarUrl", "");

        String encodedAgent = Uri.encode(agentId);
        String encodedCall = Uri.encode(callId);

        Intent fullScreenIntent = new Intent(Intent.ACTION_VIEW,
            Uri.parse("rokbot-local://agent/" + encodedAgent + "?incomingCallId=" + encodedCall));
        fullScreenIntent.setPackage(context.getPackageName());
        fullScreenIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        fullScreenIntent.putExtra(EXTRA_CALL_ID, callId);
        fullScreenIntent.putExtra(EXTRA_AGENT_ID, agentId);
        fullScreenIntent.putExtra(EXTRA_AGENT_NAME, agentName);
        fullScreenIntent.putExtra(EXTRA_AGENT_TITLE, agentTitle);
        fullScreenIntent.putExtra(EXTRA_REASON, reason);
        fullScreenIntent.putExtra(EXTRA_URGENT, urgent);
        fullScreenIntent.putExtra(EXTRA_EXPIRES_AT_MS, expiresAtMs);
        fullScreenIntent.putExtra(EXTRA_AVATAR_COLOR, avatarColor);
        fullScreenIntent.putExtra(EXTRA_AVATAR_SHAPE, avatarShape);
        fullScreenIntent.putExtra(EXTRA_AVATAR_STYLE, avatarStyle);
        fullScreenIntent.putExtra(EXTRA_AVATAR_URL, avatarUrl);
        stampInternalCallIntent(context, fullScreenIntent, callId);

        PendingIntent fullScreenPi = PendingIntent.getActivity(
            context, ID_INCOMING_CALL, fullScreenIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        Intent answerIntent = new Intent(Intent.ACTION_VIEW,
            Uri.parse("rokbot-local://agent/" + encodedAgent + "?voice=1&incomingCallId=" + encodedCall + "&callAction=accept"));
        answerIntent.setPackage(context.getPackageName());
        answerIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        answerIntent.putExtra(EXTRA_CALL_ID, callId);
        answerIntent.putExtra(EXTRA_AGENT_ID, agentId);
        answerIntent.putExtra(EXTRA_AGENT_NAME, agentName);
        answerIntent.putExtra(EXTRA_AGENT_TITLE, agentTitle);
        answerIntent.putExtra(EXTRA_REASON, reason);
        answerIntent.putExtra(EXTRA_URGENT, urgent);
        answerIntent.putExtra(EXTRA_EXPIRES_AT_MS, expiresAtMs);
        answerIntent.putExtra(EXTRA_AVATAR_COLOR, avatarColor);
        answerIntent.putExtra(EXTRA_AVATAR_SHAPE, avatarShape);
        answerIntent.putExtra(EXTRA_AVATAR_STYLE, avatarStyle);
        answerIntent.putExtra(EXTRA_AVATAR_URL, avatarUrl);
        stampInternalCallIntent(context, answerIntent, callId);

        PendingIntent answerPi = PendingIntent.getActivity(
            context, ID_INCOMING_CALL + 1, answerIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        Intent declineIntent = new Intent(context, IncomingCallActionReceiver.class);
        declineIntent.setAction(ACTION_DECLINE_INCOMING_CALL);
        declineIntent.putExtra(EXTRA_CALL_ID, callId);
        PendingIntent declinePi = PendingIntent.getBroadcast(
            context, ID_INCOMING_CALL + 2, declineIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        Person.Builder callerBuilder = new Person.Builder()
            .setName(agentName)
            .setImportant(true);
        try {
            int size = Math.max(96, context.getResources().getDimensionPixelSize(android.R.dimen.notification_large_icon_width));
            Bitmap bmp = RokBotAvatars.renderForAgent(context, agentId, avatarShape, avatarColor, agentName, size);
            if (bmp != null) {
                callerBuilder.setIcon(IconCompat.createWithBitmap(bmp));
            }
        } catch (Throwable ignored) {}
        Person caller = callerBuilder.build();

        long remainingMs = 45_000L;
        if (expiresAtMs > 0L) {
            long diff = expiresAtMs - System.currentTimeMillis();
            remainingMs = Math.max(5_000L, Math.min(120_000L, diff));
        }

        NotificationCompat.CallStyle callStyle = NotificationCompat.CallStyle.forIncomingCall(caller, declinePi, answerPi)
            .setIsVideo(false);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_INCOMING_CALL)
            .setSmallIcon(R.drawable.ic_rokbot_status)
            .setContentTitle(agentName)
            .setContentText(NotificationMarkdownFormatter.formatCollapsed(reason))
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(true)
            .setTimeoutAfter(remainingMs)
            .setContentIntent(fullScreenPi)
            .setFullScreenIntent(fullScreenPi, true)
            .setStyle(callStyle);

        Notification notif = builder.build();
        notif.flags |= Notification.FLAG_INSISTENT;

        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) nm.notify(ID_INCOMING_CALL, notif);
        } catch (SecurityException se) {
            Log.w(TAG, "POST_NOTIFICATIONS permission missing for incoming call");
        } catch (Throwable t) {
            Log.w(TAG, "Failed to post incoming call notification: " + t.getMessage());
        }
    }

    private static synchronized byte[] getOrCreateInternalHmacKey(Context context) {
        if (sInternalHmacKey != null && sInternalHmacKey.length == 32) {
            return sInternalHmacKey;
        }
        if (context == null) return null;
        Context app = context.getApplicationContext();
        Context resolved = app != null ? app : context;
        SharedPreferences prefs = resolved.getSharedPreferences(INTERNAL_AUTH_PREFS, Context.MODE_PRIVATE);
        String existing = prefs.getString(PREF_INTERNAL_HMAC_KEY, null);
        if (existing != null && !existing.isEmpty()) {
            try {
                byte[] decoded = Base64.decode(existing, Base64.NO_WRAP);
                if (decoded.length == 32) {
                    sInternalHmacKey = decoded;
                    return decoded;
                }
            } catch (Throwable ignored) {}
        }
        byte[] key = new byte[32];
        new SecureRandom().nextBytes(key);
        prefs.edit().putString(PREF_INTERNAL_HMAC_KEY, Base64.encodeToString(key, Base64.NO_WRAP)).commit();
        sInternalHmacKey = key;
        return key;
    }

    private static String computeInternalCallProof(Context context, String callId, String dataUri) {
        byte[] key = getOrCreateInternalHmacKey(context);
        if (key == null) return null;
        String safeCallId = callId != null ? callId : "";
        String safeData = dataUri != null ? dataUri : "";
        try {
            Mac mac = Mac.getInstance("HmacSHA256");
            mac.init(new SecretKeySpec(key, "HmacSHA256"));
            byte[] digest = mac.doFinal(("v1|" + safeCallId + "|" + safeData).getBytes(StandardCharsets.UTF_8));
            return Base64.encodeToString(digest, Base64.NO_WRAP | Base64.URL_SAFE | Base64.NO_PADDING);
        } catch (Throwable t) {
            return null;
        }
    }

    public static void stampInternalCallIntent(Context context, Intent intent, String callId) {
        if (context == null || intent == null) return;
        if (callId != null && !callId.isEmpty() && !intent.hasExtra(EXTRA_CALL_ID)) {
            intent.putExtra(EXTRA_CALL_ID, callId);
        }
        String boundCallId = callId != null ? callId : "";
        Uri data = intent.getData();
        String dataStr = data != null ? data.toString() : "";
        String proof = computeInternalCallProof(context, boundCallId, dataStr);
        if (proof != null) {
            intent.putExtra(EXTRA_INTERNAL_CALL_PROOF, proof);
        }
    }

    public static boolean isVerifiedInternalCallIntent(Context context, Intent intent) {
        if (context == null || intent == null) return false;
        String proof = intent.getStringExtra(EXTRA_INTERNAL_CALL_PROOF);
        if (proof == null || proof.isEmpty()) return false;
        Uri data = intent.getData();
        String dataStr = data != null ? data.toString() : "";
        String extraCallId = intent.getStringExtra(EXTRA_CALL_ID);
        String uriCallId = data != null ? data.getQueryParameter("incomingCallId") : null;
        if (extraCallId != null && !extraCallId.isEmpty()
                && uriCallId != null && !uriCallId.isEmpty()
                && !extraCallId.equals(uriCallId)) {
            return false;
        }
        String boundCallId = (extraCallId != null && !extraCallId.isEmpty())
                ? extraCallId
                : (uriCallId != null ? uriCallId : "");
        String expected = computeInternalCallProof(context, boundCallId, dataStr);
        if (expected == null) return false;
        return MessageDigest.isEqual(
                proof.getBytes(StandardCharsets.UTF_8),
                expected.getBytes(StandardCharsets.UTF_8)
        );
    }

    public static void showNotification(Context context, JSONObject item) {
        String agentId = UiChrome.jsonStr(item, "agentId", "agent-default");
        if (agentId.isEmpty()) agentId = "agent-default";
        boolean attention = "attention".equalsIgnoreCase(UiChrome.jsonStr(item, "type"));
        String channel = activeChannelId(context, attention);
        NotificationManager nm = context.getSystemService(NotificationManager.class);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O
                || nm == null
                || nm.getNotificationChannel(channel) == null) {
            createChannels(context);
            nm = context.getSystemService(NotificationManager.class);
        }
        String title = UiChrome.jsonStr(item, "title", "RokBot");
        if (title.isEmpty()) title = "RokBot";
        String body = UiChrome.jsonStr(item, "body");
        String defaultDeepLink = "rokbot-local://agent/" + agentId;
        String deepLink = UiChrome.jsonStr(item, "deepLink", defaultDeepLink);
        if (deepLink.isEmpty()
                || (!deepLink.startsWith("rokbot://")
                    && !deepLink.startsWith("rokbot-local://"))) {
            deepLink = defaultDeepLink;
        }

        Intent tapIntent = "rokbot-local://updates/android".equals(deepLink)
            ? new Intent(context, UpdateActivity.class)
            : new Intent(Intent.ACTION_VIEW, Uri.parse(deepLink));
        tapIntent.setPackage(context.getPackageName());
        tapIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);

        PendingIntent pi = PendingIntent.getActivity(
            context, idFor(agentId), tapIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(context, channel)
            : new Notification.Builder(context);
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            boolean playSound = isNotificationSoundEnabled(context);
            if (playSound) {
                Uri soundUri = resolveSoundUri(context, Storage.getStringPref(context, PREF_SOUND_KEY, DEFAULT_SOUND_KEY));
                if (soundUri != null) builder.setSound(soundUri);
            } else {
                builder.setSound(null);
            }
            builder.setPriority(Notification.PRIORITY_HIGH);
            builder.setDefaults(Notification.DEFAULT_VIBRATE);
        }

        applySmallIcon(context, builder);
        applyBotLargeIcon(context, builder, agentId);
        CharSequence collapsedBody = NotificationMarkdownFormatter.formatCollapsed(body);
        CharSequence expandedBody = NotificationMarkdownFormatter.formatExpanded(body);
        builder.setContentTitle(title)
            .setContentText(collapsedBody)
            .setStyle(new Notification.BigTextStyle().bigText(expandedBody))
            .setContentIntent(pi)
            .setAutoCancel(true)
            .setOnlyAlertOnce(false)
            .setShowWhen(true)
            .setWhen(System.currentTimeMillis())
            .setVisibility(Notification.VISIBILITY_PUBLIC)
            .setCategory(Notification.CATEGORY_MESSAGE);

        try {
            if (nm != null) nm.notify(idFor(agentId), builder.build());
        } catch (SecurityException se) {
            Log.w(TAG, "POST_NOTIFICATIONS permission missing");
        } catch (Throwable t) {
            Log.w(TAG, "Failed to post notification for " + agentId + ": " + t.getMessage());
        }
    }

    private static void showExpiredNotification(Context context) {
        createChannels(context);
        Intent intent = new Intent(context, PairingActivity.class);
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent pi = PendingIntent.getActivity(
            context, 1, intent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(context, activeChannelId(context, true))
            : new Notification.Builder(context);
        applySmallIcon(context, builder);
        builder.setContentTitle("RokBot")
            .setContentText(Localize.t(context, "设备配对已失效，点击重新连接。", "Device pairing expired. Tap to reconnect."))
            .setContentIntent(pi)
            .setAutoCancel(true);
        try {
            NotificationManager nm = context.getSystemService(NotificationManager.class);
            if (nm != null) nm.notify(ID_EXPIRED, builder.build());
        } catch (SecurityException ignored) {}
    }

    /** The Bot's own avatar (RokBot avatar style, its shape and color) as the notification large icon. */
    private static void applyBotLargeIcon(Context context, Notification.Builder builder, String agentId) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M || agentId == null || agentId.isEmpty()) return;
        try {
            RokBotAvatars.Look look = RokBotAvatars.lookForAgent(context, agentId);
            if (look == null) return;
            int size = Math.max(96, context.getResources().getDimensionPixelSize(android.R.dimen.notification_large_icon_width));
            Bitmap bmp = RokBotAvatars.render(context, look, size);
            if (bmp != null) builder.setLargeIcon(Icon.createWithBitmap(bmp));
        } catch (Throwable ignored) {}
    }

    private static volatile Object sCachedSmallIcon;

    static void applySmallIcon(Context context, Notification.Builder builder) {
        if (context == null || builder == null) return;
        try {
            int resId = context.getResources().getIdentifier(
                "rokbot_notification_icon", "drawable", context.getPackageName());
            if (resId != 0) {
                builder.setSmallIcon(resId);
                return;
            }
        } catch (Throwable ignored) {}

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) {
            try {
                Icon icon = getOrCreateMonochromeIcon(context);
                if (icon != null) {
                    builder.setSmallIcon(icon);
                    return;
                }
            } catch (Throwable ignored) {}
        }

        try {
            int appIcon = context.getApplicationInfo().icon;
            if (appIcon != 0) {
                builder.setSmallIcon(appIcon);
            }
        } catch (Throwable ignored) {}
    }

    /** Monochrome RokBot mark drawn as vectors at the status bar icon size (24 dp) of this screen. */
    private static Icon getOrCreateMonochromeIcon(Context context) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.M) return null;
        Object cached = sCachedSmallIcon;
        if (cached instanceof Icon) return (Icon) cached;

        final int size = Math.max(48, Math.round(24f * context.getResources().getDisplayMetrics().density));
        final float s = size / 1024f;
        Bitmap bmp = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(bmp);

        Paint fillPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        fillPaint.setColor(Color.WHITE);
        fillPaint.setStyle(Paint.Style.FILL);

        // RokBot Option C ("Pebble Spark") silhouette of rokbot-logo.svg, +18 deg eye cutouts and shoulder spark.
        Path head = RokBotLogo.chassisPath();
        android.graphics.Matrix toIcon = new android.graphics.Matrix();
        toIcon.setScale(s, s);
        head.transform(toIcon);
        canvas.drawPath(head, fillPaint);

        Paint clearPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
        clearPaint.setXfermode(new PorterDuffXfermode(PorterDuff.Mode.CLEAR));
        clearPaint.setStyle(Paint.Style.FILL);

        canvas.save();
        canvas.rotate(18f, 392f * s, 522f * s);
        canvas.drawRoundRect(new RectF(334f * s, 394f * s, 450f * s, 650f * s), 58f * s, 58f * s, clearPaint);
        canvas.restore();

        canvas.save();
        canvas.rotate(18f, 632f * s, 522f * s);
        canvas.drawRoundRect(new RectF(574f * s, 394f * s, 690f * s, 650f * s), 58f * s, 58f * s, clearPaint);
        canvas.restore();

        canvas.drawCircle(852f * s, 182f * s, 50f * s, fillPaint);

        Icon icon = Icon.createWithBitmap(bmp);
        sCachedSmallIcon = icon;
        return icon;
    }

    private static int idFor(String agentId) {
        return 1000 + (agentId.hashCode() & 0x7fffffff) % 1000000;
    }

    @Override
    public void onCreate() {
        super.onCreate();
        createChannels(this);
    }

    private void startForegroundCompat(Notification fg) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(ID_CONNECTION, fg, ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING);
        } else {
            startForeground(ID_CONNECTION, fg);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannels(this);
        if (!Storage.isPaired(this) || !Storage.isBackgroundNotificationsEnabled(this)) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    Notification fg = buildConnectionNotification(false);
                    startForegroundCompat(fg);
                    stopForeground(true);
                } catch (Throwable ignored) {}
            }
            synchronized (mLock) {
                mDestroyed = true;
                mRunToken++;
                Closeable stream = mActiveStream;
                mActiveStream = null;
                closeStreamAsync(stream);
                if (mWorker != null) {
                    mWorker.interrupt();
                    mWorker = null;
                }
                if (sActiveService == this) sActiveService = null;
            }
            stopSelf(startId);
            return START_NOT_STICKY;
        }
        try {
            Notification fg = buildConnectionNotification(false);
            startForegroundCompat(fg);
        } catch (Throwable t) {
            Log.w(TAG, "startForeground failed: " + t.getClass().getSimpleName());
            stopSelf(startId);
            if (AppContextHolder.isForeground()) {
                ensureForegroundPresenceStream(getApplicationContext());
            }
            return START_NOT_STICKY;
        }
        sActiveService = this;
        stopForegroundPresenceStream();
        boolean fgNow = AppContextHolder.isForeground();
        String action = intent != null ? intent.getAction() : null;
        boolean restart = ACTION_RESTART.equals(action)
                || ACTION_SYNC_FOREGROUND.equals(action)
                || (ACTION_ENSURE.equals(action)
                        && shouldRestartForForegroundChange(mDesiredForeground, mLastForegroundSent, fgNow, isWorkerAlive()));
        startOrRestartWorker(restart, fgNow);
        return START_STICKY;
    }

    @Override
    public void onTimeout(int startId, int fgsType) {
        synchronized (mLock) {
            mDestroyed = true;
            mRunToken++;
            Closeable stream = mActiveStream;
            mActiveStream = null;
            closeStreamAsync(stream);
            if (mWorker != null) mWorker.interrupt();
        }
        stopSelf(startId);
    }

    @Override
    public void onDestroy() {
        synchronized (mLock) {
            mDestroyed = true;
            mRunToken++;
            Closeable stream = mActiveStream;
            mActiveStream = null;
            closeStreamAsync(stream);
            if (sActiveService == this) sActiveService = null;
            if (mWorker != null) {
                mWorker.interrupt();
                mWorker = null;
            }
        }
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private boolean isWorkerAlive() {
        synchronized (mLock) {
            return mWorker != null && mWorker.isAlive();
        }
    }

    public void reconnectNow() {
        startOrRestartWorker(true, AppContextHolder.isForeground());
    }

    private void startOrRestartWorker(boolean forceDisconnect) {
        startOrRestartWorker(forceDisconnect, AppContextHolder.isForeground());
    }

    private void startOrRestartWorker(boolean forceDisconnect, boolean foreground) {
        synchronized (mLock) {
            mDestroyed = false;
            boolean fgChanged = (mDesiredForeground != foreground) || (mLastForegroundSent != foreground);
            boolean effectiveForce = forceDisconnect || fgChanged;
            if (mWorker != null && mWorker.isAlive() && !effectiveForce) return;
            mDesiredForeground = foreground;
            long token = ++mRunToken;
            if (effectiveForce) {
                Closeable stream = mActiveStream;
                mActiveStream = null;
                closeStreamAsync(stream);
                if (mWorker != null) mWorker.interrupt();
            }
            mWorker = new Thread(() -> runLoop(token), "rokbot-notifications-" + token);
            mWorker.setDaemon(true);
            mWorker.start();
        }
    }

    private void runLoop(long myToken) {
        int failures = 0;
        while (!mDestroyed && myToken == mRunToken && Storage.isPaired(this)
                && Storage.isBackgroundNotificationsEnabled(this)) {
            String token = Storage.getToken(this);
            String deviceId = Storage.getDeviceId(this);
            if (token == null || deviceId == null) break;

            boolean fgTransitioned = false;
            boolean sendFg = AppContextHolder.isForeground();
            try {
                if (!Storage.isNotificationsSeeded(this)) {
                    JSONArray history = HostApiClient.getNotifications(this);
                    Storage.seedNotifications(this, deviceId, history);
                }

                synchronized (mLock) {
                    if (mDestroyed || myToken != mRunToken) break;
                    sendFg = AppContextHolder.isForeground();
                    mDesiredForeground = sendFg;
                    mLastForegroundSent = sendFg;
                }
                final boolean expectedFg = sendFg;

                final Closeable[] myStream = new Closeable[1];
                PowerManager.WakeLock wl = acquireWakeLock("RokBot:NotifyStream", 10000L);
                try {
                    HostApiClient.openLiveSseStream(
                        this, "/notifications/events",
                        Storage.getNotificationCursor(this), expectedFg,
                        () -> !mDestroyed && myToken == mRunToken
                                && Storage.isBackgroundNotificationsEnabled(this)
                                && expectedFg == AppContextHolder.isForeground(),
                        new HostApiClient.SseListener() {
                            @Override
                            public void onOpening(Closeable stream) {
                                synchronized (mLock) {
                                    if (mDestroyed || myToken != mRunToken) {
                                        closeStreamAsync(stream);
                                        return;
                                    }
                                    myStream[0] = stream;
                                    mActiveStream = stream;
                                }
                            }

                            @Override
                            public void onConnected() {
                                releaseWakeLock(wl);
                                if (expectedFg != AppContextHolder.isForeground()) {
                                    closeStreamAsync(myStream[0]);
                                    return;
                                }
                                updateForegroundNotification(false);
                                // Host connection (re)established: pick up profile edits made elsewhere.
                                HostProfile.refresh(NotificationService.this, true);
                            }

                            @Override
                            public void onEvent(String id, String event, String data) {
                                if (!"notification".equals(event)) return;
                                PowerManager.WakeLock showWl = acquireWakeLock("RokBot:NotifyShow", 5000L);
                                try {
                                    JSONObject item = new JSONObject(data);
                                    deliverIncoming(NotificationService.this, deviceId, item, id, true);
                                } catch (Throwable ignored) {
                                } finally {
                                    releaseWakeLock(showWl);
                                }
                            }
                        }
                    );
                    failures = 0;
                } finally {
                    synchronized (mLock) {
                        if (myStream[0] != null && mActiveStream == myStream[0]) {
                            mActiveStream = null;
                        }
                    }
                    releaseWakeLock(wl);
                }
            } catch (HostApiClient.ApiException apiEx) {
                if (apiEx.statusCode == 401) {
                    showExpiredNotification(this);
                    break;
                }
                Log.i(TAG, "Notification stream HTTP error: " + apiEx.statusCode);
            } catch (Throwable t) {
                if (mDestroyed || myToken != mRunToken) break;
                if (sendFg != AppContextHolder.isForeground()) {
                    fgTransitioned = true;
                } else {
                    Log.i(TAG, "Notification stream error: " + t.getClass().getSimpleName());
                }
            }

            if (mDestroyed || myToken != mRunToken || !Storage.isBackgroundNotificationsEnabled(this)) break;
            if (fgTransitioned || sendFg != AppContextHolder.isForeground()) {
                failures = 0;
                continue;
            }
            updateForegroundNotification(true);
            long delay = Math.min(1000L << Math.min(failures++, 5), 30000L);
            try {
                Thread.sleep(delay);
            } catch (InterruptedException ie) {
                failures = 0;
            }
        }
        synchronized (mLock) {
            if (!mDestroyed && myToken == mRunToken) stopSelf();
        }
    }

    private Notification buildConnectionNotification(boolean reconnecting) {
        Intent openIntent = AppContextHolder.buildLauncherIntent(this);
        PendingIntent pi = PendingIntent.getActivity(
            this, 0, openIntent, PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, CHANNEL_CONNECTION)
            : new Notification.Builder(this);
        applySmallIcon(this, builder);
        return builder
            .setContentTitle(reconnecting
                ? Localize.t(this, "RokBot 重连中…", "RokBot Reconnecting…")
                : Localize.t(this, "RokBot 已连接", "RokBot Connected"))
            .setContentText(Localize.t(this, "正在后台接收实时消息通知", "Listening for real-time notifications"))
            .setContentIntent(pi)
            .setOngoing(true)
            .setShowWhen(false)
            .build();
    }

    private void updateForegroundNotification(boolean reconnecting) {
        try {
            NotificationManager nm = getSystemService(NotificationManager.class);
            if (nm != null) nm.notify(ID_CONNECTION, buildConnectionNotification(reconnecting));
        } catch (Throwable ignored) {}
    }

    private PowerManager.WakeLock acquireWakeLock(String tag, long timeoutMs) {
        try {
            PowerManager pm = getSystemService(PowerManager.class);
            if (pm != null) {
                PowerManager.WakeLock wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, tag);
                wl.acquire(timeoutMs);
                return wl;
            }
        } catch (Throwable ignored) {}
        return null;
    }

    private void releaseWakeLock(PowerManager.WakeLock wl) {
        try {
            if (wl != null && wl.isHeld()) wl.release();
        } catch (Throwable ignored) {}
    }
}
