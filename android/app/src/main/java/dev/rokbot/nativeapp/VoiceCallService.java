package dev.rokbot.nativeapp;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.graphics.Bitmap;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;
import androidx.core.app.NotificationCompat;
import androidx.core.app.Person;
import androidx.core.graphics.drawable.IconCompat;
import dev.rokbot.app.R;
import dev.rokbot.app.live.LiveActivityManager;
import dev.rokbot.app.live.LiveActivityModels;

public class VoiceCallService extends Service {
    private static final String TAG = "RokBotVoiceSvc";
    private static final int NOTIFICATION_ID = 9003;
    public static final String ACTION_START = "dev.rokbot.voice.ACTION_START";
    public static final String ACTION_UPDATE = "dev.rokbot.voice.ACTION_UPDATE";
    public static final String ACTION_TOGGLE_MUTE = "dev.rokbot.voice.ACTION_TOGGLE_MUTE";
    public static final String ACTION_END_CALL = "dev.rokbot.voice.ACTION_END_CALL";

    public interface ActionListener {
        void onToggleMute();
        void onEndCall();
    }

    private static volatile ActionListener actionListener;
    private String lastAgentId = "";
    private String lastAgentName = "Bot";
    private String lastStatusText = null;
    private String lastCaption = null;
    private long callStartedAtMs = 0L;
    private boolean lastMuted = false;

    public static void setActionListener(ActionListener listener) {
        actionListener = listener;
    }

    public static void start(Context context, String agentName) {
        start(context, "", agentName, System.currentTimeMillis());
    }

    public static void start(Context context, String agentId, String agentName, long startedAtMs) {
        Intent intent = new Intent(context, VoiceCallService.class);
        intent.setAction(ACTION_START);
        intent.putExtra("agentId", agentId != null ? agentId : "");
        intent.putExtra("agentName", agentName);
        intent.putExtra("startedAtMs", startedAtMs > 0L ? startedAtMs : System.currentTimeMillis());
        startCompat(context, intent);
    }

    public static void updateStatus(Context context, String agentName, String statusText, boolean muted) {
        updateStatus(context, "", agentName, statusText, muted, null, 0L);
    }

    public static void updateStatus(
            Context context,
            String agentId,
            String agentName,
            String statusText,
            boolean muted,
            String caption,
            long startedAtMs
    ) {
        Intent intent = new Intent(context, VoiceCallService.class);
        intent.setAction(ACTION_UPDATE);
        intent.putExtra("agentId", agentId != null ? agentId : "");
        intent.putExtra("agentName", agentName);
        intent.putExtra("statusText", statusText);
        intent.putExtra("muted", muted);
        if (caption != null) intent.putExtra("caption", caption);
        if (startedAtMs > 0L) intent.putExtra("startedAtMs", startedAtMs);
        startCompat(context, intent);
    }

    private static void startCompat(Context context, Intent intent) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent);
            } else {
                context.startService(intent);
            }
        } catch (Throwable ignored) {}
    }

    public static void stop(Context context) {
        actionListener = null;
        try {
            context.stopService(new Intent(context, VoiceCallService.class));
        } catch (Throwable ignored) {}
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        String action = intent != null ? intent.getAction() : ACTION_START;
        if (ACTION_END_CALL.equals(action)) {
            ActionListener listener = actionListener;
            if (listener != null) {
                try { listener.onEndCall(); } catch (Throwable ignored) {}
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.N) {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } else {
                stopForeground(true);
            }
            stopSelf();
            return START_NOT_STICKY;
        }
        if (ACTION_TOGGLE_MUTE.equals(action)) {
            lastMuted = !lastMuted;
            ActionListener listener = actionListener;
            if (listener != null) {
                try { listener.onToggleMute(); } catch (Throwable ignored) {}
            }
            postForegroundNotification();
            return START_NOT_STICKY;
        }

        if (intent != null) {
            String aid = intent.getStringExtra("agentId");
            if (aid != null && !aid.isEmpty()) lastAgentId = aid;
            String name = intent.getStringExtra("agentName");
            if (name != null && !name.isEmpty()) lastAgentName = name;
            if (intent.hasExtra("statusText")) {
                lastStatusText = intent.getStringExtra("statusText");
            }
            if (intent.hasExtra("caption")) {
                lastCaption = intent.getStringExtra("caption");
            }
            if (intent.hasExtra("muted")) {
                lastMuted = intent.getBooleanExtra("muted", false);
            }
            long started = intent.getLongExtra("startedAtMs", 0L);
            if (started > 0L) {
                callStartedAtMs = started;
            }
        }
        if (callStartedAtMs <= 0L) {
            callStartedAtMs = System.currentTimeMillis();
        }
        postForegroundNotification();
        return START_NOT_STICKY;
    }

    private void postForegroundNotification() {
        NotificationService.createChannels(this);
        Intent openIntent = AppContextHolder.buildLauncherIntent(this);
        openIntent.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent openPi = PendingIntent.getActivity(
            this, 0, openIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        Intent muteIntent = new Intent(this, VoiceCallService.class);
        muteIntent.setAction(ACTION_TOGGLE_MUTE);
        PendingIntent mutePi = PendingIntent.getService(
            this, 1, muteIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        Intent endIntent = new Intent(this, VoiceCallService.class);
        endIntent.setAction(ACTION_END_CALL);
        PendingIntent endPi = PendingIntent.getService(
            this, 2, endIntent,
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT
        );

        String title = Localize.t(this, "语音通话中 · " + lastAgentName, "Voice call · " + lastAgentName);
        String body;
        if (lastCaption != null && !lastCaption.trim().isEmpty()) {
            body = lastCaption.trim();
        } else if (lastStatusText != null && !lastStatusText.isEmpty()) {
            body = lastStatusText;
        } else {
            body = lastMuted
                ? Localize.t(this, "麦克风已静音", "Microphone muted")
                : Localize.t(this, "正在与 " + lastAgentName + " 通话", "Speaking with " + lastAgentName);
        }

        String muteLabel = lastMuted
            ? Localize.t(this, "取消静音", "Unmute")
            : Localize.t(this, "静音", "Mute");
        String endLabel = Localize.t(this, "挂断", "End call");

        Person.Builder callerBuilder = new Person.Builder()
            .setName(lastAgentName != null && !lastAgentName.isEmpty() ? lastAgentName : "RokBot")
            .setImportant(true);
        IconCompat avatarIcon = buildBotAvatarIcon();
        if (avatarIcon != null) {
            callerBuilder.setIcon(avatarIcon);
        }
        Person caller = callerBuilder.build();

        String shortText = LiveActivityModels.INSTANCE.truncateShortText(
            lastMuted ? Localize.t(this, "已静音", "Muted") : Localize.t(this, "通话中", "Call"),
            LiveActivityModels.SHORT_TEXT_MAX_CHARS
        );
        boolean promote = LiveActivityManager.INSTANCE.isEnabled(this);

        NotificationCompat.CallStyle callStyle = NotificationCompat.CallStyle.forOngoingCall(caller, endPi)
            .setIsVideo(false);

        NotificationCompat.Builder builder = new NotificationCompat.Builder(this, NotificationService.CHANNEL_VOICE_CALL)
            .setSmallIcon(R.drawable.ic_rokbot_status)
            .setContentTitle(title)
            .setContentText(body)
            .setContentIntent(openPi)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setColorized(false)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setWhen(callStartedAtMs)
            .setUsesChronometer(true)
            .setStyle(callStyle)
            .setShortCriticalText(shortText)
            .setRequestPromotedOngoing(promote)
            .addAction(new NotificationCompat.Action.Builder(0, muteLabel, mutePi).build());

        Notification notif = builder.build();
        if (Build.VERSION.SDK_INT >= 36) {
            Log.i(TAG, "VoiceCall posted promotable=" + notif.hasPromotableCharacteristics()
                + " promoteRequested=" + promote
                + " canPostPromoted=" + LiveActivityManager.INSTANCE.canPostPromotedNotifications(this));
        }
        try {
            if (Build.VERSION.SDK_INT >= 30) {
                startForeground(NOTIFICATION_ID, notif, ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE);
            } else {
                startForeground(NOTIFICATION_ID, notif);
            }
        } catch (SecurityException se) {
            try {
                startForeground(NOTIFICATION_ID, notif);
            } catch (Throwable ignored) {}
        } catch (Throwable ignored) {}
    }

    private IconCompat buildBotAvatarIcon() {
        try {
            int size = Math.max(96, getResources().getDimensionPixelSize(android.R.dimen.notification_large_icon_width));
            Bitmap bmp = RokBotAvatars.renderForAgent(this, lastAgentId, "blob", "blue", lastAgentName, size);
            return bmp != null ? IconCompat.createWithBitmap(bmp) : null;
        } catch (Throwable ignored) {
            return null;
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
