package dev.rokbot.nativeapp;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

import java.io.File;

/**
 * Foreground service handling resilient background APK / delta pre-downloads with HTTP Range
 * resumption and transient backoff retries, without popping or auto-launching the installer.
 */
public class UpdateDownloadService extends Service {
    private static final String TAG = "RokBotUpdateSvc";
    public static final String CHANNEL_UPDATES = "updates";
    public static final int NOTIFICATION_ID = 9009;
    public static final String ACTION_DOWNLOAD_UPDATE = "dev.rokbot.nativeapp.DOWNLOAD_UPDATE";
    static final long ATTEMPT_INACTIVITY_TIMEOUT_MS = 120_000L;
    static final long ATTEMPT_TOTAL_DEADLINE_MS = 15L * 60_000L;
    static final long RETRY_BACKOFF_UNIT_MS = 2_000L;

    public interface StageAttemptLauncher {
        void launch(Context app, UpdateManager.UpdateManifestInfo info, UpdateManager.Callback callback);
    }

    public interface StageProgressSink {
        void onProgress(String message, int progressPercent);
        void onReady(Context app, UpdateManager.UpdateManifestInfo info, File stagedApk);
        void onError(Context app, String message);
    }

    private static volatile boolean sRunning = false;
    private static int sLatestStartId = 0;
    private static volatile UpdateManager.UpdateManifestInfo sPendingInfo;

    public static void enqueue(Context context, UpdateManager.UpdateManifestInfo info) {
        if (context == null || info == null) return;
        final Context app = context.getApplicationContext();
        if (!Storage.isAutoDownloadUpdatesEnabled(app)) return;
        sPendingInfo = info;
        Intent intent = new Intent(app, UpdateDownloadService.class);
        intent.setAction(ACTION_DOWNLOAD_UPDATE);
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                app.startForegroundService(intent);
            } else {
                app.startService(intent);
            }
        } catch (Throwable t) {
            Log.w(TAG, "ForegroundService start fallback: " + t.getMessage());
            AppUpdater.download(app);
        }
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        createChannel(this);
        promoteForeground(Localize.t(this, "正在后台准备应用更新…", "Downloading update in background…"), 0);

        final UpdateManager.UpdateManifestInfo info = sPendingInfo != null ? sPendingInfo : AppUpdater.info();
        synchronized (UpdateDownloadService.class) {
            sLatestStartId = startId;
            if (info == null || !Storage.isAutoDownloadUpdatesEnabled(this)) {
                if (!sRunning) {
                    stopServiceWithStartId(sLatestStartId);
                }
                return START_NOT_STICKY;
            }
            if (sRunning) {
                return START_NOT_STICKY;
            }
            sRunning = true;
        }
        final Context app = getApplicationContext();
        new Thread(() -> {
            try {
                runWithRetry(app, info);
            } finally {
                final int latestStartId;
                synchronized (UpdateDownloadService.class) {
                    sRunning = false;
                    latestStartId = sLatestStartId;
                }
                stopServiceWithStartId(latestStartId);
            }
        }, "RokBotBgUpdate").start();
        return START_NOT_STICKY;
    }

    protected void stopServiceWithStartId(int startId) {
        stopSelf(startId);
    }

    private void runWithRetry(Context app, UpdateManager.UpdateManifestInfo info) {
        runWithRetry(
                app,
                info,
                UpdateManager::stageFromInfoAsync,
                ATTEMPT_INACTIVITY_TIMEOUT_MS,
                ATTEMPT_TOTAL_DEADLINE_MS,
                RETRY_BACKOFF_UNIT_MS,
                new StageProgressSink() {
                    @Override
                    public void onProgress(String message, int progressPercent) {
                        AppUpdater.onBackgroundProgress(message, progressPercent);
                        promoteForeground(message, progressPercent);
                    }

                    @Override
                    public void onReady(Context ctx, UpdateManager.UpdateManifestInfo manifestInfo, File stagedApk) {
                        AppUpdater.onBackgroundReady(ctx, manifestInfo, stagedApk);
                    }

                    @Override
                    public void onError(Context ctx, String message) {
                        AppUpdater.onBackgroundError(ctx, message);
                    }
                }
        );
    }

    public static void runWithRetry(
            Context app,
            UpdateManager.UpdateManifestInfo info,
            StageAttemptLauncher launcher,
            long inactivityTimeoutMs,
            long totalAttemptDeadlineMs,
            long retryBackoffUnitMs,
            StageProgressSink sink
    ) {
        final int maxRetries = 3;
        final long effectiveInactivityMs = Math.max(1L, inactivityTimeoutMs);
        final long effectiveTotalMs = Math.max(effectiveInactivityMs, totalAttemptDeadlineMs);
        for (int attempt = 1; attempt <= maxRetries; attempt++) {
            if (!Storage.isAutoDownloadUpdatesEnabled(app)) return;
            final int currentAttempt = attempt;
            final boolean[] succeeded = new boolean[1];
            final boolean[] fatal = new boolean[1];
            final Object latch = new Object();
            final boolean[] finished = new boolean[1];
            final long attemptStartMs = monotonicMillis();
            final long[] lastActivityMs = new long[] { attemptStartMs };
            final long totalDeadlineMs = attemptStartMs + effectiveTotalMs;

            launcher.launch(app, info, new UpdateManager.Callback() {
                @Override
                public void onStage(String message, int progressPercent) {
                    synchronized (latch) {
                        lastActivityMs[0] = monotonicMillis();
                    }
                    if (sink != null) {
                        sink.onProgress(message, progressPercent);
                    }
                }

                @Override
                public void onUpToDate(String currentVersion, String shortSha) {
                    synchronized (latch) {
                        succeeded[0] = true;
                        finished[0] = true;
                        lastActivityMs[0] = monotonicMillis();
                        latch.notifyAll();
                    }
                }

                @Override
                public void onReady(File stagedApk, String versionLabel, boolean usedDelta, long downloadBytes, long fullBytes, String notes) {
                    if (sink != null) {
                        sink.onReady(app, info, stagedApk);
                    }
                    synchronized (latch) {
                        succeeded[0] = true;
                        finished[0] = true;
                        lastActivityMs[0] = monotonicMillis();
                        latch.notifyAll();
                    }
                }

                @Override
                public void onError(String message) {
                    boolean isFatal = message != null && (message.contains("SHA-256") || message.contains("signature") || message.contains("证书"));
                    if ((currentAttempt >= maxRetries || isFatal) && sink != null) {
                        sink.onError(app, message);
                    }
                    synchronized (latch) {
                        if (isFatal) {
                            fatal[0] = true;
                        }
                        finished[0] = true;
                        lastActivityMs[0] = monotonicMillis();
                        latch.notifyAll();
                    }
                }
            });

            boolean interrupted = false;
            synchronized (latch) {
                while (!finished[0]) {
                    long now = monotonicMillis();
                    long remainingIdle = (lastActivityMs[0] + effectiveInactivityMs) - now;
                    long remainingTotal = totalDeadlineMs - now;
                    long waitMs = Math.min(remainingIdle, remainingTotal);
                    if (waitMs <= 0L) {
                        break;
                    }
                    try {
                        latch.wait(waitMs);
                    } catch (InterruptedException e) {
                        interrupted = true;
                        Thread.currentThread().interrupt();
                        break;
                    }
                }
            }
            if (interrupted || !finished[0]) {
                // Never spawn a concurrent stageFromInfoAsync while a prior attempt is still in flight.
                if (!finished[0] && !interrupted && sink != null) {
                    sink.onError(app, Localize.t(app, "更新下载超时，请稍后重试", "Update download timed out"));
                }
                return;
            }
            if (succeeded[0] || fatal[0]) return;
            if (attempt < maxRetries && retryBackoffUnitMs > 0L) {
                try {
                    Thread.sleep(retryBackoffUnitMs * attempt);
                } catch (InterruptedException e) {
                    Thread.currentThread().interrupt();
                    return;
                }
            }
        }
    }

    private static long monotonicMillis() {
        return java.util.concurrent.TimeUnit.NANOSECONDS.toMillis(System.nanoTime());
    }

    private void promoteForeground(String text, int progress) {
        try {
            Intent open = new Intent(this, UpdateActivity.class);
            open.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP);
            PendingIntent pi = PendingIntent.getActivity(this, 9010, open,
                    PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
            Notification.Builder b = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? new Notification.Builder(this, CHANNEL_UPDATES)
                    : new Notification.Builder(this);
            NotificationService.applySmallIcon(this, b);
            b.setContentTitle(Localize.t(this, "RokBot 更新准备", "RokBot Update"))
                    .setContentText(text != null ? text : "")
                    .setContentIntent(pi)
                    .setOngoing(true)
                    .setOnlyAlertOnce(true);
            if (progress > 0 && progress < 100) {
                b.setProgress(100, progress, false);
            }
            Notification n = b.build();
            if (Build.VERSION.SDK_INT >= 29) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC);
            } else {
                startForeground(NOTIFICATION_ID, n);
            }
        } catch (Throwable ignored) {}
    }

    private static void createChannel(Context ctx) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager nm = ctx.getSystemService(NotificationManager.class);
            if (nm == null) return;
            NotificationChannel ch = new NotificationChannel(
                    CHANNEL_UPDATES,
                    Localize.t(ctx, "应用后台更新", "Background App Updates"),
                    NotificationManager.IMPORTANCE_LOW);
            nm.createNotificationChannel(ch);
        }
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }
}
