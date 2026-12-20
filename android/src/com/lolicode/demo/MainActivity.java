package com.lolicode.demo;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Context;
import android.content.ContentResolver;
import android.content.Intent;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.media.MediaMetadataRetriever;
import android.net.Uri;
import android.provider.OpenableColumns;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Base64;
import android.util.Log;
import android.view.View;
import android.webkit.ConsoleMessage;
import android.webkit.JavascriptInterface;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Toast;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.lang.ref.WeakReference;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/** Основной экран LoliCode: WebView с локальным интерфейсом и нативный мост. */
public class MainActivity extends Activity {
    private static final String TAG = "LoliCode";
    private static final String START_URL = "file:///android_asset/real/index.html";
    private static final int REQ_NOTIFICATIONS = 1001;
    private static final int REQ_STORAGE_LEGACY = 1002;
    private static final int REQ_ATTACHMENTS = 1003;
    private static final long MAX_ATTACH_BYTES = 25L * 1024 * 1024;
    private static final int MAX_ATTACH_COUNT = 10;
    private static final long ATTACH_TTL_MS = 24L * 60 * 60 * 1000;
    private static final int BG_COLOR = 0xFF0C0715;
    private static final String SHARED_ROOT = "/storage/emulated/0";

    private static WeakReference<MainActivity> current;

    private WebView webView;
    private final Handler ui = new Handler(Looper.getMainLooper());
    private String attachRequestId;

    static void emitToWeb(String event, JSONObject data) {
        if (data == null) data = new JSONObject();
        final String js = "window.LoliEvents && window.LoliEvents.emit(" + JSONObject.quote(event) + "," + data.toString() + ");";
        final MainActivity act = current == null ? null : current.get();
        if (act == null || act.webView == null) return;
        act.ui.post(new Runnable() {
            @Override public void run() {
                if (act.webView != null) {
                    try {
                        act.webView.evaluateJavascript(js, null);
                    } catch (Exception e) {
                        Log.w(TAG, "evaluateJavascript failed", e);
                    }
                }
            }
        });
    }

    @SuppressLint({"SetJavaScriptEnabled", "AddJavascriptInterface"})
    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        current = new WeakReference<MainActivity>(this);
        LinuxManager.init(getApplicationContext());
        LinuxManager.setListener(new LinuxManager.StateListener() {
            @Override public void onState(String state, String message) {
                // MainActivity сам получает статус через события; сервис обновляет уведомление.
            }
        });

        webView = new WebView(this);
        webView.setBackgroundColor(BG_COLOR);
        webView.setOverScrollMode(View.OVER_SCROLL_NEVER);

        WebSettings s = webView.getSettings();
        s.setJavaScriptEnabled(true);
        s.setDomStorageEnabled(true);
        s.setAllowFileAccess(true);
        s.setAllowContentAccess(false);
        s.setAllowFileAccessFromFileURLs(false);
        s.setAllowUniversalAccessFromFileURLs(false);
        s.setJavaScriptCanOpenWindowsAutomatically(false);
        s.setSupportZoom(false);
        s.setBuiltInZoomControls(false);
        s.setDisplayZoomControls(false);
        s.setTextZoom(100);
        s.setMediaPlaybackRequiresUserGesture(true);
        s.setCacheMode(WebSettings.LOAD_NO_CACHE);

        webView.addJavascriptInterface(new Bridge(), "LoliNative");

        webView.setWebViewClient(new WebViewClient() {
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                return true; // интерфейс полностью локальный, внешние переходы не нужны
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return true;
            }
        });
        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public boolean onConsoleMessage(ConsoleMessage cm) {
                Log.d(TAG + "JS", cm.message() + " (" + cm.sourceId() + ":" + cm.lineNumber() + ")");
                return true;
            }
        });

        setContentView(webView);
        webView.loadUrl(START_URL);
    }

    @Override
    protected void onResume() {
        super.onResume();
        current = new WeakReference<MainActivity>(this);
        emitResumeState();
    }

    private void emitResumeState() {
        try {
            JSONObject o = new JSONObject();
            o.put("allFiles", hasAllFilesAccess());
            o.put("notifications", hasNotificationPermission());
            o.put("linux", LinuxManager.statusJson());
            emitToWeb("resume", o);
        } catch (Exception ignored) {}
    }

    @Override
    protected void onDestroy() {
        if (current != null && current.get() == this) current = null;
        super.onDestroy();
    }

    @Override
    public void onBackPressed() {
        if (webView == null) {
            super.onBackPressed();
            return;
        }
        webView.evaluateJavascript(
                "(function(){try{return !!(window.LoliBack && window.LoliBack());}catch(e){return false;}})()",
                new ValueCallback<String>() {
                    @Override public void onReceiveValue(String value) {
                        if (!"true".equals(value)) {
                            finish();
                        }
                    }
                });
    }

    // ---------------- permissions ----------------

    private boolean hasAllFilesAccess() {
        if (Build.VERSION.SDK_INT >= 30) {
            return Environment.isExternalStorageManager();
        }
        return checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE) == PackageManager.PERMISSION_GRANTED;
    }

    private boolean hasNotificationPermission() {
        if (Build.VERSION.SDK_INT >= 33) {
            return checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED;
        }
        return true;
    }

    private void openAllFilesSettings() {
        if (Build.VERSION.SDK_INT >= 30) {
            if (Environment.isExternalStorageManager()) return;
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_APP_ALL_FILES_ACCESS_PERMISSION,
                        Uri.parse("package:" + getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
                return;
            } catch (Exception e) {
                Log.w(TAG, "app all files intent failed", e);
            }
            try {
                Intent i = new Intent(Settings.ACTION_MANAGE_ALL_FILES_ACCESS_PERMISSION);
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
                return;
            } catch (Exception e) {
                Log.w(TAG, "all files list intent failed", e);
            }
            try {
                Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS,
                        Uri.parse("package:" + getPackageName()));
                i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(i);
            } catch (Exception e) {
                toast("Не удалось открыть настройки разрешений");
            }
        } else {
            requestPermissions(new String[]{
                    Manifest.permission.READ_EXTERNAL_STORAGE,
                    Manifest.permission.WRITE_EXTERNAL_STORAGE
            }, REQ_STORAGE_LEGACY);
        }
    }

    @Override
    public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] grantResults) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults);
        emitResumeState();
    }

    private void toast(final String msg) {
        ui.post(new Runnable() {
            @Override public void run() {
                Toast.makeText(MainActivity.this, msg, Toast.LENGTH_SHORT).show();
            }
        });
    }

    // ---------------- native bridge ----------------

    private final class Bridge {
        @JavascriptInterface
        public String getDeviceInfo() {
            JSONObject o = new JSONObject();
            try {
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                o.put("versionName", pi.versionName);
                o.put("versionCode", pi.versionCode);
                o.put("sdk", Build.VERSION.SDK_INT);
                o.put("model", Build.MODEL);
                o.put("allFiles", hasAllFilesAccess());
                o.put("notifications", hasNotificationPermission());
                o.put("linux", LinuxManager.statusJson());
            } catch (Exception e) {
                try { o.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) {}
            }
            return o.toString();
        }

        @JavascriptInterface
        public String getLinuxStatus() {
            return LinuxManager.statusString();
        }

        @JavascriptInterface
        public void startLinux() {
            ui.post(new Runnable() {
                @Override public void run() {
                    if (Build.VERSION.SDK_INT >= 33 && !hasNotificationPermission()) {
                        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
                    }
                    Intent svc = new Intent(MainActivity.this, LinuxService.class);
                    if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc);
                    else startService(svc);
                    LinuxManager.startAsync(MainActivity.this);
                }
            });
        }

        @JavascriptInterface
        public void stopLinux() {
            ui.post(new Runnable() {
                @Override public void run() {
                    stopService(new Intent(MainActivity.this, LinuxService.class));
                    LinuxManager.stop();
                }
            });
        }

        @JavascriptInterface
        public void requestAllFilesAccess() {
            ui.post(new Runnable() {
                @Override public void run() {
                    if (Build.VERSION.SDK_INT >= 33 && !hasNotificationPermission()) {
                        // не блокируем: пользователь попросит отдельно
                    }
                    openAllFilesSettings();
                }
            });
        }

        @JavascriptInterface
        public void requestNotifications() {
            ui.post(new Runnable() {
                @Override public void run() {
                    if (Build.VERSION.SDK_INT >= 33) {
                        requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQ_NOTIFICATIONS);
                    }
                }
            });
        }

        @JavascriptInterface
        public String getSession() {
            return SecureStore.load(MainActivity.this, "session");
        }

        @JavascriptInterface
        public void saveSession(String json) {
            if (json != null) SecureStore.save(MainActivity.this, "session", json);
        }

        @JavascriptInterface
        public void clearSession() {
            SecureStore.clear(MainActivity.this, "session");
        }

        @JavascriptInterface
        public void opencodeRequest(int id, String method, String path, String body) {
            LinuxManager.request(id, method, path, body);
        }

        @JavascriptInterface
        public String getProviders() {
            return LinuxManager.readProviders();
        }

        @JavascriptInterface
        public String saveProviders(String json, boolean restart) {
            JSONObject res = new JSONObject();
            try {
                boolean ok = LinuxManager.saveProviders(json);
                res.put("ok", ok);
                boolean restarting = false;
                if (ok && restart && LinuxManager.isRunning()) {
                    restarting = LinuxManager.restartAsync(MainActivity.this);
                }
                res.put("restarting", restarting);
                if (!ok) res.put("error", "Не удалось записать настройки провайдеров");
            } catch (Exception e) {
                try {
                    res.put("ok", false);
                    res.put("restarting", false);
                    res.put("error", String.valueOf(e.getMessage()));
                } catch (Exception ignored) {}
            }
            return res.toString();
        }

        @JavascriptInterface
        public void fetchModels(int id, String baseURL, String apiKey) {
            LinuxManager.fetchModels(id, baseURL, apiKey);
        }

        @JavascriptInterface
        public void toastMessage(String msg) {
            toast(msg == null ? "" : msg);
        }

        /**
         * Открывает системный выбор файлов (SAF) с поддержкой нескольких файлов.
         * Результат приходит событием attachmentsPicked с id, который передал JS.
         */
        @JavascriptInterface
        public void pickAttachments(final String requestId) {
            ui.post(new Runnable() {
                @Override public void run() {
                    attachRequestId = requestId == null ? "" : requestId;
                    try {
                        Intent i = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                        i.addCategory(Intent.CATEGORY_OPENABLE);
                        i.setType("*/*");
                        i.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
                        i.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
                        startActivityForResult(i, REQ_ATTACHMENTS);
                    } catch (Exception e) {
                        attachRequestId = null;
                        emitAttachmentsError(requestId, "Не удалось открыть выбор файлов");
                    }
                }
            });
        }

        @JavascriptInterface
        public void removeAttachment(String path) {
            if (path == null || path.isEmpty()) return;
            final File f = new File(path);
            final File dir = LinuxManager.attachmentsDir();
            try {
                String canon = f.getCanonicalPath();
                if (!canon.startsWith(dir.getCanonicalPath() + "/")) return;
            } catch (Exception e) {
                return;
            }
            ui.post(new Runnable() {
                @Override public void run() {
                    if (f.isFile()) f.delete();
                }
            });
        }

        @JavascriptInterface
        public String listDir(String path) {
            return listDirRaw(path);
        }

        /**
         * Асинхронный листинг папки: диск и сортировка не блокируют JS-поток,
         * поэтому переключение вкладок остаётся мгновенным даже на больших папках.
         */
        @JavascriptInterface
        public void listDirAsync(final int id, final String path) {
            Runnable task = new Runnable() {
                @Override public void run() {
                    String raw = listDirRaw(path);
                    JSONObject ev = new JSONObject();
                    try {
                        ev.put("id", id);
                        ev.put("data", raw);
                    } catch (Exception ignored) {}
                    emitToWeb("listDirResult", ev);
                }
            };
            try {
                LinuxManager.pool.execute(task);
            } catch (Throwable t) {
                task.run();
            }
        }

        @JavascriptInterface
        public String makeDir(String path) {
            return simpleOp(path, true, false, false);
        }

        @JavascriptInterface
        public String createFile(String path) {
            return simpleOp(path, false, true, false);
        }

        @JavascriptInterface
        public String deletePath(String path) {
            return simpleOp(path, false, false, true);
        }

        private String simpleOp(String path, boolean mkdir, boolean createFile, boolean delete) {
            JSONObject res = new JSONObject();
            try {
                if (!hasAllFilesAccess()) { res.put("ok", false); res.put("error", "Нет разрешения на все файлы"); return res.toString(); }
                File f = new File(path);
                if (!isAllowed(f)) { res.put("ok", false); res.put("error", "Эта папка недоступна"); return res.toString(); }
                String canon = f.getCanonicalPath();
                if (canon.equals(SHARED_ROOT) || canon.equals("/storage/emulated") || canon.equals("/storage")) {
                    res.put("ok", false); res.put("error", "Эту папку нельзя изменять"); return res.toString();
                }
                if (mkdir) {
                    if (!f.mkdir() && !(f.exists() && f.isDirectory())) {
                        res.put("ok", false); res.put("error", "Не удалось создать папку"); return res.toString();
                    }
                } else if (createFile) {
                    if (!f.createNewFile()) {
                        res.put("ok", false); res.put("error", "Файл уже существует или не создан"); return res.toString();
                    }
                } else if (delete) {
                    if (!deleteRecursive(f)) {
                        res.put("ok", false); res.put("error", "Не удалось удалить"); return res.toString();
                    }
                }
                res.put("ok", true);
            } catch (Exception e) {
                try { res.put("ok", false); res.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) {}
            }
            return res.toString();
        }

        @JavascriptInterface
        public String renamePath(String oldPath, String newName) {
            JSONObject res = new JSONObject();
            try {
                if (!hasAllFilesAccess()) { res.put("ok", false); res.put("error", "Нет разрешения на все файлы"); return res.toString(); }
                if (newName == null || newName.isEmpty() || newName.contains("/") || newName.equals(".") || newName.equals("..")) {
                    res.put("ok", false); res.put("error", "Недопустимое имя"); return res.toString();
                }
                File oldF = new File(oldPath);
                if (!isAllowed(oldF)) { res.put("ok", false); res.put("error", "Эта папка недоступна"); return res.toString(); }
                String canon = oldF.getCanonicalPath();
                if (canon.equals(SHARED_ROOT)) { res.put("ok", false); res.put("error", "Эту папку нельзя переименовать"); return res.toString(); }
                if (!oldF.exists()) { res.put("ok", false); res.put("error", "Файл не найден"); return res.toString(); }
                File newF = new File(oldF.getParentFile(), newName);
                if (newF.exists()) { res.put("ok", false); res.put("error", "Имя уже занято"); return res.toString(); }
                if (!oldF.renameTo(newF)) { res.put("ok", false); res.put("error", "Не удалось переименовать"); return res.toString(); }
                res.put("ok", true);
                res.put("path", newF.getAbsolutePath());
            } catch (Exception e) {
                try { res.put("ok", false); res.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) {}
            }
            return res.toString();
        }

        @JavascriptInterface
        public String readTextFile(String path) {
            JSONObject res = new JSONObject();
            try {
                if (!hasAllFilesAccess()) { res.put("ok", false); res.put("error", "Нет разрешения на все файлы"); return res.toString(); }
                File f = new File(path);
                if (!isAllowed(f)) { res.put("ok", false); res.put("error", "Файл недоступен"); return res.toString(); }
                if (!f.isFile()) { res.put("ok", false); res.put("error", "Это не файл"); return res.toString(); }
                if (f.length() > 512 * 1024) { res.put("ok", false); res.put("error", "Файл больше 512 КБ — предпросмотр недоступен"); return res.toString(); }
                byte[] data = readAllBytes(f);
                for (byte b : data) {
                    if (b == 0) { res.put("ok", false); res.put("error", "Похоже, это бинарный файл"); return res.toString(); }
                }
                res.put("ok", true);
                res.put("content", new String(data, StandardCharsets.UTF_8));
            } catch (Exception e) {
                try { res.put("ok", false); res.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) {}
            }
            return res.toString();
        }
    }

    /** Читает содержимое папки в JSON (вызывается и синхронно, и из фонового потока). */
    private String listDirRaw(String path) {
        JSONObject res = new JSONObject();
        try {
            if (!hasAllFilesAccess()) { res.put("ok", false); res.put("error", "Нет разрешения на все файлы"); return res.toString(); }
            File dir = new File(path == null || path.isEmpty() ? SHARED_ROOT : path);
            if (!isAllowed(dir)) { res.put("ok", false); res.put("error", "Эта папка недоступна"); return res.toString(); }
            if (!dir.exists() || !dir.isDirectory()) { res.put("ok", false); res.put("error", "Папка не найдена"); return res.toString(); }
            File[] files = dir.listFiles();
            if (files == null) files = new File[0];
            List<File> list = new ArrayList<File>(Arrays.asList(files));
            Collections.sort(list, new Comparator<File>() {
                @Override public int compare(File a, File b) {
                    if (a.isDirectory() != b.isDirectory()) return a.isDirectory() ? -1 : 1;
                    return a.getName().compareToIgnoreCase(b.getName());
                }
            });
            String canon = dir.getCanonicalPath();
            JSONArray arr = new JSONArray();
            int limit = Math.min(list.size(), 3000);
            for (int i = 0; i < limit; i++) {
                File f = list.get(i);
                JSONObject e = new JSONObject();
                e.put("name", f.getName());
                e.put("path", f.getAbsolutePath());
                e.put("dir", f.isDirectory());
                e.put("size", f.isDirectory() ? 0 : f.length());
                e.put("canRead", f.canRead());
                arr.put(e);
            }
            res.put("ok", true);
            res.put("path", canon);
            res.put("entries", arr);
            res.put("truncated", list.size() > limit);
        } catch (Exception e) {
            try { res.put("ok", false); res.put("error", String.valueOf(e.getMessage())); } catch (Exception ignored) {}
        }
        return res.toString();
    }

    // ---------------- вложения ----------------

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == REQ_ATTACHMENTS) {
            final String rid = attachRequestId == null ? "" : attachRequestId;
            attachRequestId = null;
            final List<Uri> uris = new ArrayList<Uri>();
            if (resultCode == RESULT_OK && data != null) {
                // ClipData.getItems() обходит все выбранные файлы; getData() — для одного.
                if (data.getClipData() != null) {
                    for (int i = 0; i < data.getClipData().getItemCount(); i++) {
                        Uri u = data.getClipData().getItemAt(i).getUri();
                        if (u != null) uris.add(u);
                    }
                } else if (data.getData() != null) {
                    uris.add(data.getData());
                }
            }
            if (uris.isEmpty()) {
                try {
                    JSONObject res = new JSONObject();
                    res.put("id", rid);
                    res.put("files", new JSONArray());
                    res.put("cancelled", true);
                    emitToWeb("attachmentsPicked", res);
                } catch (Exception ignored) {}
                return;
            }
            // Копирование может быть долгим (видео), поэтому не блокируем UI-поток.
            new Thread(new Runnable() {
                @Override public void run() {
                    emitAttachmentsCopied(rid, uris);
                }
            }, "loli-attachments").start();
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private void emitAttachmentsError(String requestId, String error) {
        try {
            JSONObject res = new JSONObject();
            res.put("id", requestId == null ? "" : requestId);
            res.put("files", new JSONArray());
            res.put("error", error);
            emitToWeb("attachmentsPicked", res);
        } catch (Exception ignored) {}
    }

    private void emitAttachmentsCopied(String requestId, List<Uri> uris) {
        JSONObject res = new JSONObject();
        try {
            File dir = LinuxManager.attachmentsDir();
            if (!dir.exists()) dir.mkdirs();
            pruneAttachments(dir);
            final ContentResolver cr = getContentResolver();
            JSONArray files = new JSONArray();
            JSONArray skipped = new JSONArray();
            String token = Long.toString(System.currentTimeMillis(), 36);
            int total = Math.min(uris.size(), MAX_ATTACH_COUNT);
            if (uris.size() > MAX_ATTACH_COUNT) {
                JSONObject s = new JSONObject();
                s.put("name", "Ещё " + (uris.size() - MAX_ATTACH_COUNT) + " файл(ов)");
                s.put("reason", "за один раз можно до " + MAX_ATTACH_COUNT + " файлов");
                skipped.put(s);
            }
            for (int i = 0; i < total; i++) {
                Uri uri = uris.get(i);
                String displayName = "file";
                long declaredSize = -1;
                try {
                    Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null);
                    if (c != null) {
                        try {
                            if (c.moveToFirst()) {
                                int ni = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                                int si = c.getColumnIndex(OpenableColumns.SIZE);
                                if (ni >= 0 && !c.isNull(ni)) displayName = c.getString(ni);
                                if (si >= 0 && !c.isNull(si)) declaredSize = c.getLong(si);
                            }
                        } finally { c.close(); }
                    }
                } catch (Exception ignored) {}
                if (displayName == null || displayName.trim().isEmpty()) {
                    String last = uri.getLastPathSegment();
                    displayName = last == null || last.isEmpty() ? "file" : last;
                }
                if (declaredSize > MAX_ATTACH_BYTES) {
                    skipped.put(describeSkip(displayName, "больше " + (MAX_ATTACH_BYTES / 1024 / 1024) + " МБ"));
                    continue;
                }
                String mime = null;
                try { mime = cr.getType(uri); } catch (Exception ignored) {}
                if (mime == null || mime.isEmpty()) mime = guessMime(displayName);
                String safe = i + "_" + token + "_" + sanitizeFileName(displayName);
                File out = new File(dir, safe);
                long size = -1;
                boolean tooBig = false;
                try {
                    java.io.InputStream in = cr.openInputStream(uri);
                    if (in == null) throw new IOException("openInputStream вернул null");
                    FileOutputStream fos = new FileOutputStream(out);
                    try {
                        byte[] buf = new byte[32768];
                        long copied = 0;
                        int r;
                        while ((r = in.read(buf)) != -1) {
                            copied += r;
                            if (copied > MAX_ATTACH_BYTES) { tooBig = true; break; }
                            fos.write(buf, 0, r);
                        }
                        size = copied;
                    } finally {
                        try { fos.close(); } catch (Exception ignored) {}
                        try { in.close(); } catch (Exception ignored) {}
                    }
                } catch (Exception e) {
                    if (out.exists()) out.delete();
                    skipped.put(describeSkip(displayName, "не удалось прочитать файл"));
                    continue;
                }
                if (tooBig) {
                    if (out.exists()) out.delete();
                    skipped.put(describeSkip(displayName, "больше " + (MAX_ATTACH_BYTES / 1024 / 1024) + " МБ"));
                    continue;
                }
                JSONObject f = new JSONObject();
                f.put("name", displayName);
                f.put("mime", mime);
                f.put("size", size);
                f.put("path", out.getAbsolutePath());
                f.put("guest", LinuxManager.attachmentsGuestPath(safe));
                String thumb = makeAttachmentThumb(out, mime);
                if (thumb != null) f.put("thumb", thumb);
                files.put(f);
            }
            res.put("id", requestId == null ? "" : requestId);
            res.put("files", files);
            res.put("skipped", skipped);
        } catch (Exception e) {
            try {
                res = new JSONObject();
                res.put("id", requestId == null ? "" : requestId);
                res.put("files", new JSONArray());
                res.put("error", "Не удалось подготовить вложения: " + String.valueOf(e.getMessage()));
            } catch (Exception ignored) {}
        }
        emitToWeb("attachmentsPicked", res);
    }

    private static JSONObject describeSkip(String name, String reason) {
        JSONObject s = new JSONObject();
        try {
            s.put("name", name);
            s.put("reason", reason);
        } catch (Exception ignored) {}
        return s;
    }

    /** Удаляет старые вложения из кэша, чтобы не раздувать хранилище. */
    private static void pruneAttachments(File dir) {
        try {
            File[] list = dir.listFiles();
            if (list == null) return;
            long now = System.currentTimeMillis();
            for (File f : list) {
                if (f.isFile() && now - f.lastModified() > ATTACH_TTL_MS) f.delete();
            }
        } catch (Exception ignored) {}
    }

    private static String sanitizeFileName(String name) {
        String s = name == null ? "file" : name.replace('\\', '/');
        int slash = s.lastIndexOf('/');
        if (slash >= 0) s = s.substring(slash + 1);
        s = s.replaceAll("[^A-Za-z0-9._-]", "_");
        s = s.replaceAll("^\\.+", "");
        if (s.isEmpty()) s = "file";
        if (s.length() > 80) {
            int dot = s.lastIndexOf('.');
            String ext = dot > 0 && s.length() - dot <= 12 ? s.substring(dot) : "";
            s = s.substring(0, 80 - ext.length()) + ext;
        }
        return s;
    }

    private static String guessMime(String name) {
        int dot = name == null ? -1 : name.lastIndexOf('.');
        if (dot > 0 && dot < name.length() - 1) {
            String ext = name.substring(dot + 1).toLowerCase();
            switch (ext) {
                case "jpg": case "jpeg": return "image/jpeg";
                case "png": return "image/png";
                case "gif": return "image/gif";
                case "webp": return "image/webp";
                case "heic": return "image/heic";
                case "mp4": return "video/mp4";
                case "mov": return "video/quicktime";
                case "webm": return "video/webm";
                case "mkv": return "video/x-matroska";
                case "mp3": return "audio/mpeg";
                case "wav": return "audio/wav";
                case "ogg": return "audio/ogg";
                case "m4a": return "audio/mp4";
                case "pdf": return "application/pdf";
                case "txt": case "md": case "log": case "csv": case "json": case "xml": case "yaml": case "yml": case "ini": case "conf": return "text/plain";
                case "js": case "ts": case "jsx": case "tsx": case "py": case "java": case "kt": case "c": case "h": case "cpp": case "cs": case "go": case "rs": case "rb": case "php": case "sh": case "html": case "css": case "sql": return "text/plain";
                case "zip": return "application/zip";
                case "apk": return "application/vnd.android.package-archive";
                default: return "application/octet-stream";
            }
        }
        return "application/octet-stream";
    }

    /** Небольшая превьюшка для фото и видео (data URL), чтобы показать её в чипе. */
    private static String makeAttachmentThumb(File f, String mime) {
        try {
            if (mime == null) return null;
            Bitmap bmp = null;
            if (mime.startsWith("image/")) {
                BitmapFactory.Options o = new BitmapFactory.Options();
                o.inJustDecodeBounds = true;
                BitmapFactory.decodeFile(f.getAbsolutePath(), o);
                if (o.outWidth <= 0 || o.outHeight <= 0) return null;
                int sample = 1;
                while (o.outWidth / sample > 512 || o.outHeight / sample > 512) sample *= 2;
                BitmapFactory.Options o2 = new BitmapFactory.Options();
                o2.inSampleSize = sample;
                bmp = BitmapFactory.decodeFile(f.getAbsolutePath(), o2);
            } else if (mime.startsWith("video/")) {
                MediaMetadataRetriever mmr = new MediaMetadataRetriever();
                try {
                    mmr.setDataSource(f.getAbsolutePath());
                    bmp = mmr.getFrameAtTime(1000000, MediaMetadataRetriever.OPTION_CLOSEST_SYNC);
                    if (bmp == null) bmp = mmr.getFrameAtTime();
                } finally {
                    try { mmr.release(); } catch (Exception ignored) {}
                }
            }
            if (bmp == null) return null;
            int w = bmp.getWidth();
            int h = bmp.getHeight();
            int max = Math.max(w, h);
            int target = 220;
            if (max > target) {
                float k = target / (float) max;
                Bitmap small = Bitmap.createScaledBitmap(bmp, Math.max(1, Math.round(w * k)), Math.max(1, Math.round(h * k)), true);
                if (small != bmp) bmp.recycle();
                bmp = small;
            }
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            bmp.compress(Bitmap.CompressFormat.JPEG, 72, bos);
            bmp.recycle();
            return "data:image/jpeg;base64," + Base64.encodeToString(bos.toByteArray(), Base64.NO_WRAP);
        } catch (Throwable t) {
            return null;
        }
    }

    private static byte[] readAllBytes(File f) throws IOException {
        try (FileInputStream fis = new FileInputStream(f)) {
            ByteArrayOutputStream bos = new ByteArrayOutputStream((int) Math.min(f.length(), 512 * 1024));
            byte[] buf = new byte[16384];
            int r;
            while ((r = fis.read(buf)) != -1) bos.write(buf, 0, r);
            return bos.toByteArray();
        }
    }

    private static boolean isAllowed(File f) {
        try {
            String canon = f.getCanonicalPath();
            return canon.equals(SHARED_ROOT) || canon.startsWith(SHARED_ROOT + "/");
        } catch (Exception e) {
            return false;
        }
    }

    private static boolean deleteRecursive(File f) {
        if (f == null || !f.exists()) return true;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) if (!deleteRecursive(c)) return false;
            }
        }
        return f.delete();
    }
}
