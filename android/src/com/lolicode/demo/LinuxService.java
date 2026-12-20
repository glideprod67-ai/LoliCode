package com.lolicode.demo;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.IBinder;
import android.util.Log;

/** Foreground-сервис, который держит Linux (proot) и OpenCode-сервер живыми. */
public class LinuxService extends Service {
    private static final String TAG = "LoliCodeService";
    private static final String CHANNEL_ID = "lolicode_linux";
    private static final int NOTIFICATION_ID = 4201;

    private static final int STATE_UNKNOWN = 0;
    private static final int STATE_STARTING = 1;
    private static final int STATE_RUNNING = 2;
    private static final int STATE_STOPPED = 3;
    private static final int STATE_ERROR = 4;

    private boolean foregroundStarted = false;

    @Override
    public void onCreate() {
        super.onCreate();
        LinuxManager.init(getApplicationContext());
        LinuxManager.setListener(new LinuxManager.StateListener() {
            @Override
            public void onState(String state, String message) {
                updateNotification(state, message);
            }
        });
    }

    @Override
    public int onStartCommand(Intent intent, int flags, int startId) {
        LinuxManager.init(getApplicationContext());
        updateNotification(LinuxManager.state, LinuxManager.message);
        try {
            Notification n = buildNotification(LinuxManager.state, LinuxManager.message);
            if (Build.VERSION.SDK_INT >= 34) {
                startForeground(NOTIFICATION_ID, n, ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
            } else {
                startForeground(NOTIFICATION_ID, n);
            }
            foregroundStarted = true;
        } catch (Exception e) {
            Log.w(TAG, "startForeground failed", e);
        }
        LinuxManager.startAsync(getApplicationContext());
        return START_STICKY;
    }

    @Override
    public void onDestroy() {
        try {
            LinuxManager.stop();
        } catch (Exception e) {
            Log.w(TAG, "stop failed", e);
        }
        try {
            LinuxManager.setListener(null);
        } catch (Exception ignored) {}
        if (foregroundStarted && Build.VERSION.SDK_INT >= 24) {
            try {
                stopForeground(STOP_FOREGROUND_REMOVE);
            } catch (Exception ignored) {}
        }
        foregroundStarted = false;
        super.onDestroy();
    }

    @Override
    public IBinder onBind(Intent intent) {
        return null;
    }

    private int stateCategory(String state) {
        if ("running".equals(state)) return STATE_RUNNING;
        if ("installing".equals(state) || "starting".equals(state)) return STATE_STARTING;
        if ("error".equals(state)) return STATE_ERROR;
        if ("stopped".equals(state) || "not_installed".equals(state)) return STATE_STOPPED;
        return STATE_UNKNOWN;
    }

    private void updateNotification(String state, String message) {
        try {
            NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
            if (nm == null) return;
            ensureChannel(nm);
            int cat = stateCategory(state);
            int lastCat = lastNotifiedCategory;
            String lastMsg = lastNotifiedMessage;
            if (cat == lastCat && eq(message, lastMsg)) return;
            lastNotifiedCategory = cat;
            lastNotifiedMessage = message;
            Notification n = buildNotification(state, message);
            if (cat == STATE_RUNNING || cat == STATE_STARTING) {
                if (foregroundStarted) nm.notify(NOTIFICATION_ID, n);
            } else {
                if (foregroundStarted) {
                    if (Build.VERSION.SDK_INT >= 24) {
                        try { stopForeground(STOP_FOREGROUND_DETACH); } catch (Exception ignored) {}
                    }
                    foregroundStarted = false;
                }
                nm.cancel(NOTIFICATION_ID);
            }
        } catch (Exception e) {
            Log.w(TAG, "updateNotification failed", e);
        }
    }

    private static boolean eq(String a, String b) {
        return a == null ? b == null : a.equals(b);
    }

    private int lastNotifiedCategory = -1;
    private String lastNotifiedMessage = null;

    private void ensureChannel(NotificationManager nm) {
        if (Build.VERSION.SDK_INT < 26) return;
        if (nm.getNotificationChannel(CHANNEL_ID) != null) return;
        NotificationChannel ch = new NotificationChannel(
                CHANNEL_ID,
                "Linux и OpenCode",
                NotificationManager.IMPORTANCE_LOW);
        ch.setDescription("Локальный Linux и сервер OpenCode");
        ch.setShowBadge(false);
        nm.createNotificationChannel(ch);
    }

    @SuppressWarnings("deprecation")
    private Notification buildNotification(String state, String message) {
        NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
        if (nm != null) ensureChannel(nm);

        Intent open = new Intent(this, MainActivity.class);
        open.setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        int flags = PendingIntent.FLAG_UPDATE_CURRENT;
        if (Build.VERSION.SDK_INT >= 23) flags |= PendingIntent.FLAG_IMMUTABLE;
        PendingIntent pi = PendingIntent.getActivity(this, 0, open, flags);

        String title;
        String text;
        if ("running".equals(state)) {
            title = "LoliCode работает";
            text = LinuxManager.port > 0
                    ? "Linux и OpenCode на 127.0.0.1:" + LinuxManager.port
                    : "Linux и OpenCode запущены";
        } else if ("installing".equals(state)) {
            title = "LoliCode: установка Linux";
            text = message == null || message.isEmpty() ? "Распаковка Alpine…" : message;
        } else if ("starting".equals(state)) {
            title = "LoliCode: запуск";
            text = message == null || message.isEmpty() ? "Запуск OpenCode…" : message;
        } else {
            title = "LoliCode";
            text = message == null || message.isEmpty() ? "Linux остановлен" : message;
        }

        Notification.Builder b;
        if (Build.VERSION.SDK_INT >= 26) {
            b = new Notification.Builder(this, CHANNEL_ID);
        } else {
            b = new Notification.Builder(this);
        }
        b.setContentTitle(title)
                .setContentText(text)
                .setSmallIcon(android.R.drawable.stat_sys_download_done)
                .setContentIntent(pi)
                .setOngoing("running".equals(state) || "installing".equals(state) || "starting".equals(state))
                .setOnlyAlertOnce(true);
        if (Build.VERSION.SDK_INT >= 17) {
            b.setShowWhen(false);
        }
        if (Build.VERSION.SDK_INT >= 21) {
            b.setCategory(Notification.CATEGORY_SERVICE);
        }
        return b.build();
    }
}
