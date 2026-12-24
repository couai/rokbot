package dev.rokbot.nativeapp;

import android.app.Notification;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;

public class VoiceCallService extends Service {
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
    private String lastAgentName = "Bot";
    private String lastStatusText = null;
    private boolean lastMuted = false;

    public static void setActionListener(ActionListener listener) {
        actionListener = listener;
    }

    public static void start(Context context, String agentName) {
        Intent intent = new Intent(context, VoiceCallService.class);
        intent.setAction(ACTION_START);
        intent.putExtra("agentName", agentName);
        startCompat(context, intent);
    }

    public static void updateStatus(Context context, String agentName, String statusText, boolean muted) {
        Intent intent = new Intent(context, VoiceCallService.class);
        intent.setAction(ACTION_UPDATE);
        intent.putExtra("agentName", agentName);
        intent.putExtra("statusText", statusText);
        intent.putExtra("muted", muted);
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
                @SuppressWarnings("deprecation")
                boolean unused = true;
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
            String name = intent.getStringExtra("agentName");
            if (name != null && !name.isEmpty()) lastAgentName = name;
            if (intent.hasExtra("statusText")) {
                lastStatusText = intent.getStringExtra("statusText");
            }
            if (intent.hasExtra("muted")) {
                lastMuted = intent.getBooleanExtra("muted", false);
            }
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
        String body = (lastStatusText != null && !lastStatusText.isEmpty())
            ? lastStatusText
            : (lastMuted
                ? Localize.t(this, "麦克风已静音", "Microphone muted")
                : Localize.t(this, "正在与 " + lastAgentName + " 通话", "Speaking with " + lastAgentName));

        String muteLabel = lastMuted
            ? Localize.t(this, "取消静音", "Unmute")
            : Localize.t(this, "静音", "Mute");
        String endLabel = Localize.t(this, "挂断", "End call");

        Notification.Builder builder = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
            ? new Notification.Builder(this, NotificationService.CHANNEL_VOICE_CALL)
            : new Notification.Builder(this);
        NotificationService.applySmallIcon(this, builder);
        builder
            .setContentTitle(title)
            .setContentText(body)
            .setContentIntent(openPi)
            .setOngoing(true)
            .addAction(new Notification.Action.Builder(null, muteLabel, mutePi).build())
            .addAction(new Notification.Action.Builder(null, endLabel, endPi).build());

        Notification notif = builder.build();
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

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
