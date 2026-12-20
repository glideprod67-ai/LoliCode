package com.lolicode.demo;

import android.Manifest;
import android.content.Context;
import android.content.pm.ApplicationInfo;
import android.content.pm.PackageManager;
import android.net.ConnectivityManager;
import android.net.LinkProperties;
import android.net.Network;
import android.os.Build;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.StatFs;
import android.system.Os;
import android.util.Base64;
import android.util.Log;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.BufferedInputStream;
import java.io.BufferedReader;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedList;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.zip.GZIPInputStream;

/**
 * Управляет локальным Linux (Alpine + proot) и сервером OpenCode внутри него.
 * Все процессы работают с правами приложения, без root.
 */
final class LinuxManager {
    private static final String TAG = "LoliCodeLinux";
    private static final String MARKER = ".lolicode-rootfs-ok";
    private static final String OPENCODE_BIN = "usr/local/bin/opencode";
    private static final int MIN_FREE_BYTES = 500 * 1024 * 1024;
    private static final long ROOTFS_BYTES_TTL_MS = 30L * 1000L;
    private static volatile long rootfsBytesCache = -1;
    private static volatile long rootfsBytesAt = 0;
    private static volatile boolean rootfsBytesBusy = false;
    /** Каталог вложений чата в кэше приложения (на хосте). */
    static final String ATTACHMENTS_DIR_NAME = "chat_attachments";
    /** Куда этот каталог смонтирован внутри proot. */
    static final String ATTACHMENTS_GUEST = "/root/.loli-attachments";

    interface StateListener {
        void onState(String state, String message);
    }

    static Context app;
    static File linuxDir;
    static File rootfsDir;
    static File tmpDir;
    static File prootTmpDir;
    static StateListener listener;

    static volatile Process proc;
    static volatile int port = 0;
    static volatile String password = "";
    static volatile String state = "unknown";
    static volatile String message = "";
    static volatile String lastError = "";
    static volatile boolean workerActive = false;
    static volatile String opencodeVersion = "";
    static volatile String workDir = "/root";

    static final Object LOCK = new Object();
    static final List<String> logs = Collections.synchronizedList(new LinkedList<String>());
    static final ExecutorService pool = Executors.newCachedThreadPool();
    static final SecureRandom random = new SecureRandom();

    private LinuxManager() {}

    static synchronized void init(Context ctx) {
        if (app != null) return;
        app = ctx.getApplicationContext();
        linuxDir = new File(app.getFilesDir(), "linux");
        rootfsDir = new File(linuxDir, "rootfs");
        tmpDir = new File(linuxDir, "rootfs.tmp");
        prootTmpDir = new File(app.getCacheDir(), "proot");
        if (isInstalled()) {
            state = isProcessAlive() ? "running" : "stopped";
            if ("stopped".equals(state)) message = "Linux установлен, но не запущен";
        } else {
            state = "not_installed";
            message = "Linux ещё не установлен";
        }
    }

    /** Хост-каталог вложений: кэш приложения, доступный без разрешений. */
    static File attachmentsDir() {
        return new File(app.getCacheDir(), ATTACHMENTS_DIR_NAME);
    }

    /** Путь файла вложения внутри proot (его понимает OpenCode в file:// URL). */
    static String attachmentsGuestPath(String fileName) {
        return ATTACHMENTS_GUEST + "/" + fileName;
    }

    static boolean isInstalled() {
        if (rootfsDir == null) return false;
        return new File(rootfsDir, MARKER).isFile()
                && new File(rootfsDir, OPENCODE_BIN).isFile();
    }

    static boolean isProcessAlive() {
        Process p = proc;
        if (p == null) return false;
        try {
            p.exitValue();
            return false;
        } catch (IllegalThreadStateException e) {
            return true;
        }
    }

    static boolean isRunning() {
        return isProcessAlive() && "running".equals(state);
    }

    static void setListener(StateListener l) {
        listener = l;
    }

    private static void setState(String newState, String msg) {
        state = newState;
        message = msg == null ? "" : msg;
        if (!"error".equals(newState)) lastError = "error".equals(state) ? lastError : lastError;
        emitStatus();
    }

    private static void fail(String msg, Exception e) {
        if (e != null) Log.w(TAG, msg, e);
        lastError = msg + (e != null && e.getMessage() != null ? ": " + e.getMessage() : "");
        state = "error";
        message = lastError;
        addLog("ОШИБКА: " + lastError);
        emitStatus();
    }

    static JSONObject statusJson() {
        JSONObject o = new JSONObject();
        try {
            o.put("state", state);
            o.put("message", message);
            o.put("error", lastError == null ? "" : lastError);
            o.put("installed", isInstalled());
            o.put("running", isRunning());
            o.put("port", port);
            o.put("opencodeVersion", opencodeVersion);
            o.put("workDir", workDir);
            o.put("rootfsBytes", rootfsBytesCached());
            JSONArray arr = new JSONArray();
            synchronized (logs) {
                for (String line : logs) arr.put(line);
            }
            o.put("logs", arr);
        } catch (Exception ignored) {}
        return o;
    }

    private static void emitStatus() {
        final JSONObject data = statusJson();
        final String s = state;
        final String m = message;
        new Handler(Looper.getMainLooper()).post(new Runnable() {
            @Override public void run() {
                StateListener l = listener;
                if (l != null) l.onState(s, m);
            }
        });
        MainActivity.emitToWeb("linuxStatus", data);
    }

    static String statusString() {
        return statusJson().toString();
    }

    private static void emitProgress(String stage, int entries) {
        try {
            JSONObject o = new JSONObject();
            o.put("stage", stage);
            o.put("entries", entries);
            MainActivity.emitToWeb("linuxProgress", o);
        } catch (Exception ignored) {}
    }

    private static void addLog(String line) {
        if (line == null) return;
        synchronized (logs) {
            logs.add(line);
            while (logs.size() > 160) logs.remove(0);
        }
        try {
            JSONObject o = new JSONObject();
            o.put("line", line);
            MainActivity.emitToWeb("linuxLog", o);
        } catch (Exception ignored) {}
    }

    private static long dirSize(File dir) {
        if (dir == null || !dir.exists()) return 0;
        if (dir.isFile()) return dir.length();
        long total = 0;
        File[] files = dir.listFiles();
        if (files != null) {
            for (File f : files) total += dirSize(f);
        }
        return total;
    }

    /** Сбрасывает кэш размера rootfs (например, после установки или удаления Linux). */
    static void invalidateRootfsBytes() {
        rootfsBytesCache = -1;
        rootfsBytesAt = 0;
    }

    /**
     * Размер rootfs для статуса. Полный обход тысяч файлов Alpine/OpenCode
     * выполняется в фоне и кэшируется: смена вкладок и возврат в приложение
     * больше не ждут диск.
     */
    private static long rootfsBytesCached() {
        File dir = rootfsDir;
        if (dir == null || !dir.exists()) return 0;
        long cached = rootfsBytesCache;
        long now = System.currentTimeMillis();
        boolean stale = cached < 0 || now - rootfsBytesAt > ROOTFS_BYTES_TTL_MS;
        if (stale && !rootfsBytesBusy) {
            rootfsBytesBusy = true;
            try {
                pool.execute(new Runnable() {
                    @Override public void run() {
                        try {
                            long v = dirSize(rootfsDir);
                            long prev = rootfsBytesCache;
                            rootfsBytesCache = v;
                            rootfsBytesAt = System.currentTimeMillis();
                            if (prev < 0 || Math.abs(v - prev) > 1024L * 1024L) {
                                MainActivity.emitToWeb("linuxStatus", statusJson());
                            }
                        } catch (Throwable ignored) {
                        } finally {
                            rootfsBytesBusy = false;
                        }
                    }
                });
            } catch (Throwable t) {
                rootfsBytesBusy = false;
            }
        }
        return cached < 0 ? 0 : cached;
    }

    private static void deleteRecursive(File f) {
        if (f == null || !f.exists()) return;
        if (f.isDirectory()) {
            File[] children = f.listFiles();
            if (children != null) {
                for (File c : children) deleteRecursive(c);
            }
        }
        //noinspection ResultOfMethodCallIgnored
        f.delete();
    }

    static void startAsync(Context ctx) {
        init(ctx);
        synchronized (LOCK) {
            if (workerActive) return;
            if (isRunning()) {
                emitStatus();
                return;
            }
            workerActive = true;
        }
        pool.execute(new Runnable() {
            @Override public void run() {
                startWorker();
            }
        });
    }

    private static void startWorker() {
        try {
            lastError = "";
            if (isInstalled() && isProcessAlive() && "running".equals(state)) {
                emitStatus();
                return;
            }
            if (!isInstalled()) {
                install();
            }
            if (isProcessAlive()) {
                stopProcess();
            }
            state = "starting";
            message = "Запуск Linux и OpenCode…";
            emitStatus();
            startProcess();
            waitServerReady();
            state = "running";
            message = "Linux и OpenCode работают";
            addLog("OpenCode готов на 127.0.0.1:" + port);
            emitStatus();
        } catch (Exception e) {
            stopProcess();
            fail("Не удалось запустить Linux", e);
        } finally {
            workerActive = false;
        }
    }

    /** Перезапускает уже работающий OpenCode, чтобы применить новый конфиг провайдеров. */
    static boolean restartAsync(Context ctx) {
        init(ctx);
        synchronized (LOCK) {
            if (workerActive) return false;
            if (!isInstalled()) return false;
            workerActive = true;
        }
        pool.execute(new Runnable() {
            @Override public void run() {
                try {
                    lastError = "";
                    stopProcess();
                    state = "starting";
                    message = "Перезапуск OpenCode…";
                    emitStatus();
                    startProcess();
                    waitServerReady();
                    state = "running";
                    message = "Linux и OpenCode работают";
                    addLog("OpenCode перезапущен с новыми настройками");
                    emitStatus();
                } catch (Exception e) {
                    stopProcess();
                    fail("Не удалось перезапустить OpenCode", e);
                } finally {
                    workerActive = false;
                }
            }
        });
        return true;
    }

    /** Файл с настройками пользовательских провайдеров в приватном хранилище приложения. */
    private static File providersFile() {
        return new File(app.getFilesDir(), "providers.json");
    }

    static String readProviders() {
        try {
            File f = providersFile();
            if (!f.isFile()) return "{\"providers\":[]}";
            return readAll(new FileInputStream(f));
        } catch (Exception e) {
            return "{\"providers\":[]}";
        }
    }

    static boolean saveProviders(String json) {
        try {
            if (app == null) return false;
            JSONObject root;
            try {
                root = new JSONObject(json == null ? "{}" : json);
            } catch (Exception e) {
                root = new JSONObject();
            }
            JSONArray src = root.optJSONArray("providers");
            JSONArray clean = new JSONArray();
            if (src != null) {
                for (int i = 0; i < src.length(); i++) {
                    JSONObject p = src.optJSONObject(i);
                    if (p == null) continue;
                    String id = p.optString("id", "").trim();
                    if (!id.matches("[a-z0-9][a-z0-9_-]{0,31}") || "opencode".equals(id)) continue;
                    String base = p.optString("baseURL", "").trim();
                    if (!(base.startsWith("http://") || base.startsWith("https://"))) continue;
                    while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
                    JSONArray models = p.optJSONArray("models");
                    JSONArray cleanModels = new JSONArray();
                    if (models != null) {
                        for (int j = 0; j < models.length(); j++) {
                            JSONObject m = models.optJSONObject(j);
                            if (m == null) continue;
                            String mid = m.optString("id", "").trim();
                            if (mid.isEmpty()) continue;
                            JSONObject cm = new JSONObject();
                            cm.put("id", mid);
                            String mname = m.optString("name", mid).trim();
                            cm.put("name", mname.isEmpty() ? mid : mname);
                            cm.put("reasoning", m.optBoolean("reasoning", false));
                            cleanModels.put(cm);
                        }
                    }
                    if (cleanModels.length() == 0) continue;
                    JSONObject cp = new JSONObject();
                    cp.put("id", id);
                    String name = p.optString("name", id).trim();
                    cp.put("name", name.isEmpty() ? id : name);
                    cp.put("baseURL", base);
                    cp.put("apiKey", p.optString("apiKey", ""));
                    cp.put("models", cleanModels);
                    clean.put(cp);
                }
            }
            JSONObject out = new JSONObject();
            out.put("providers", clean);
            writeText(providersFile(), out.toString());
            return true;
        } catch (Exception e) {
            addLog("Не удалось сохранить провайдеров: " + e.getMessage());
            return false;
        }
    }

    /** Собирает opencode.json из providers.json для встроенного OpenCode. */
    private static String buildOpencodeConfig() {
        JSONObject out = new JSONObject();
        JSONObject providerOut = new JSONObject();
        try {
            JSONObject root = new JSONObject(readProviders());
            JSONArray arr = root.optJSONArray("providers");
            if (arr != null) {
                for (int i = 0; i < arr.length(); i++) {
                    JSONObject p = arr.optJSONObject(i);
                    if (p == null) continue;
                    String id = p.optString("id", "").trim();
                    if (!id.matches("[a-z0-9][a-z0-9_-]{0,31}") || "opencode".equals(id)) continue;
                    String base = p.optString("baseURL", "").trim();
                    if (!(base.startsWith("http://") || base.startsWith("https://"))) continue;
                    while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
                    JSONArray models = p.optJSONArray("models");
                    JSONObject modelsOut = new JSONObject();
                    if (models != null) {
                        for (int j = 0; j < models.length(); j++) {
                            JSONObject m = models.optJSONObject(j);
                            if (m == null) continue;
                            String mid = m.optString("id", "").trim();
                            if (mid.isEmpty()) continue;
                            JSONObject mv = new JSONObject();
                            String mname = m.optString("name", mid).trim();
                            mv.put("name", mname.isEmpty() ? mid : mname);
                            mv.put("reasoning", m.optBoolean("reasoning", false));
                            mv.put("tool_call", true);
                            modelsOut.put(mid, mv);
                        }
                    }
                    if (modelsOut.length() == 0) continue;
                    JSONObject pv = new JSONObject();
                    pv.put("npm", "@ai-sdk/openai-compatible");
                    String name = p.optString("name", id).trim();
                    pv.put("name", name.isEmpty() ? id : name);
                    JSONObject opts = new JSONObject();
                    opts.put("baseURL", base);
                    String key = p.optString("apiKey", "");
                    opts.put("apiKey", key.isEmpty() ? "local" : key);
                    pv.put("options", opts);
                    pv.put("models", modelsOut);
                    providerOut.put(id, pv);
                }
            }
            out.put("$schema", "https://opencode.ai/config.json");
            out.put("provider", providerOut);
        } catch (Exception e) {
            addLog("Ошибка сборки конфига провайдеров: " + e.getMessage());
        }
        return out.toString();
    }

    private static void writeOpencodeConfig() {
        try {
            if (rootfsDir == null) return;
            File cfg = new File(rootfsDir, "root/.config/opencode/opencode.json");
            File parent = cfg.getParentFile();
            if (parent != null && !parent.exists()) parent.mkdirs();
            writeText(cfg, buildOpencodeConfig());
            try { Os.chmod(cfg.getAbsolutePath(), 0600); } catch (Exception ignored) {}
        } catch (Exception e) {
            addLog("Не удалось записать конфиг OpenCode: " + e.getMessage());
        }
    }

    /** Загружает список моделей у OpenAI-совместимого API. */
    static void fetchModels(final int reqId, final String baseURL, final String apiKey) {
        pool.execute(new Runnable() {
            @Override public void run() {
                JSONObject ev = new JSONObject();
                HttpURLConnection c = null;
                try {
                    ev.put("id", reqId);
                    String base = baseURL == null ? "" : baseURL.trim();
                    if (!(base.startsWith("http://") || base.startsWith("https://"))) {
                        throw new IOException("Base URL должен начинаться с http:// или https://");
                    }
                    while (base.endsWith("/")) base = base.substring(0, base.length() - 1);
                    String full = base.endsWith("/models") ? base : base + "/models";
                    URL url = new URL(full);
                    c = (HttpURLConnection) url.openConnection();
                    c.setConnectTimeout(8000);
                    c.setReadTimeout(15000);
                    c.setRequestMethod("GET");
                    c.setRequestProperty("Accept", "application/json");
                    if (apiKey != null && !apiKey.isEmpty()) {
                        c.setRequestProperty("Authorization", "Bearer " + apiKey);
                    }
                    int code = c.getResponseCode();
                    InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
                    String resp = is == null ? "" : readAll(is);
                    if (is != null) is.close();
                    if (code < 200 || code >= 300) {
                        throw new IOException("API ответил ошибкой " + code + (resp.isEmpty() ? "" : ": " + shorten(resp, 160)));
                    }
                    String trimmed = resp.trim();
                    JSONArray src = null;
                    if (trimmed.startsWith("[")) {
                        src = new JSONArray(trimmed);
                    } else {
                        JSONObject root = new JSONObject(trimmed);
                        src = root.optJSONArray("data");
                        if (src == null) src = root.optJSONArray("models");
                    }
                    JSONArray out = new JSONArray();
                    if (src != null) {
                        for (int i = 0; i < src.length() && out.length() < 500; i++) {
                            Object item = src.opt(i);
                            String id = "";
                            String name = "";
                            if (item instanceof JSONObject) {
                                JSONObject o = (JSONObject) item;
                                id = o.optString("id", o.optString("name", "")).trim();
                                name = o.optString("name", o.optString("display_name", "")).trim();
                            } else if (item != null) {
                                id = String.valueOf(item).trim();
                            }
                            if (id.isEmpty()) continue;
                            JSONObject mo = new JSONObject();
                            mo.put("id", id);
                            mo.put("name", name.isEmpty() ? id : name);
                            out.put(mo);
                        }
                    }
                    ev.put("ok", true);
                    ev.put("models", out);
                } catch (Exception e) {
                    String msg = e.getMessage() == null ? e.toString() : e.getMessage();
                    try {
                        ev.put("id", reqId);
                        ev.put("ok", false);
                        ev.put("error", msg);
                    } catch (Exception ignored) {}
                } finally {
                    if (c != null) c.disconnect();
                }
                MainActivity.emitToWeb("modelsFetched", ev);
            }
        });
    }

    private static void install() throws Exception {
        state = "installing";
        message = "Проверка свободного места…";
        emitStatus();

        StatFs stat = new StatFs(app.getFilesDir().getAbsolutePath());
        long free = stat.getAvailableBytes();
        if (free < MIN_FREE_BYTES) {
            throw new IOException("Недостаточно места: нужно около 500 МБ, свободно "
                    + (free / 1024 / 1024) + " МБ");
        }

        if (!linuxDir.exists() && !linuxDir.mkdirs()) {
            throw new IOException("Не удалось создать папку Linux");
        }
        deleteRecursive(tmpDir);
        deleteRecursive(rootfsDir);
        if (!tmpDir.mkdirs()) throw new IOException("Не удалось создать временную папку");

        message = "Распаковка Alpine Linux…";
        emitStatus();
        emitProgress("rootfs", 0);
        try (InputStream in = new GZIPInputStream(new BufferedInputStream(app.getAssets().open("rootfs.tar.gz"), 65536))) {
            extractTar(in, tmpDir, null, null);
        }
        addLog("Alpine rootfs распакован");

        // Каталоги, которые в архиве были точками монтирования, создаём сами.
        for (String dirName : new String[]{"tmp", "dev", "proc", "sys", "run", "media", "mnt", "storage", "sdcard"}) {
            File d = new File(tmpDir, dirName);
            if (!d.isDirectory() && !d.mkdirs() && !d.isDirectory()) {
                throw new IOException("Не удалось создать папку /" + dirName);
            }
        }
        Os.chmod(new File(tmpDir, "tmp").getAbsolutePath(), 01777);
        for (String dirName : new String[]{"dev", "proc", "sys", "run", "media", "mnt", "storage", "sdcard"}) {
            try { Os.chmod(new File(tmpDir, dirName).getAbsolutePath(), 0755); } catch (Exception ignored) {}
        }

        writeResolvConf(new File(tmpDir, "etc/resolv.conf"));
        File hosts = new File(tmpDir, "etc/hosts");
        if (!hosts.exists()) writeText(hosts, "127.0.0.1 localhost\n");

        message = "Установка OpenCode…";
        emitStatus();
        emitProgress("opencode", 0);
        File ocOut = new File(tmpDir, OPENCODE_BIN);
        File ocParent = ocOut.getParentFile();
        if (ocParent != null && !ocParent.exists() && !ocParent.mkdirs()) {
            throw new IOException("Не удалось создать папку для OpenCode");
        }
        try (InputStream in = new GZIPInputStream(new BufferedInputStream(app.getAssets().open("opencode.tgz"), 65536))) {
            extractTar(in, tmpDir, "bin/opencode", ocOut);
        } catch (Exception e) {
            throw new IOException("Не удалось распаковать OpenCode: " + e.getMessage(), e);
        }
        if (!ocOut.isFile() || ocOut.length() < 1024 * 1024) {
            throw new IOException("В архиве не найден бинарник OpenCode");
        }
        Os.chmod(ocOut.getAbsolutePath(), 0755);
        writeText(new File(tmpDir, MARKER), "lolicode-rootfs-0.2.0\n");
        Os.chmod(new File(tmpDir, MARKER).getAbsolutePath(), 0644);

        if (!tmpDir.renameTo(rootfsDir)) {
            throw new IOException("Не удалось завершить установку Linux (переименование)");
        }
        invalidateRootfsBytes();
        addLog("Linux и OpenCode установлены");
    }

    private static void writeResolvConf(File out) {
        StringBuilder sb = new StringBuilder();
        try {
            ConnectivityManager cm = (ConnectivityManager) app.getSystemService(Context.CONNECTIVITY_SERVICE);
            if (cm != null) {
                Network n = cm.getActiveNetwork();
                if (n != null) {
                    LinkProperties lp = cm.getLinkProperties(n);
                    if (lp != null) {
                        for (InetAddress addr : lp.getDnsServers()) {
                            if (addr != null && addr.getHostAddress() != null) {
                                sb.append("nameserver ").append(addr.getHostAddress()).append('\n');
                            }
                        }
                    }
                }
            }
        } catch (Exception e) {
            Log.w(TAG, "DNS lookup failed", e);
        }
        if (sb.length() == 0) {
            sb.append("nameserver 1.1.1.1\nnameserver 8.8.8.8\n");
        } else if (!sb.toString().contains("8.8.8.8")) {
            sb.append("nameserver 8.8.8.8\n");
        }
        try {
            if (out.getParentFile() != null) out.getParentFile().mkdirs();
            if (out.exists() || out.getParentFile() != null && new File(out.getParentFile(), out.getName()).exists()) {
                //noinspection ResultOfMethodCallIgnored
                out.delete();
            }
            writeText(out, sb.toString());
            Os.chmod(out.getAbsolutePath(), 0644);
        } catch (Exception e) {
            Log.w(TAG, "writeResolvConf failed", e);
        }
    }

    private static void writeText(File f, String text) throws IOException {
        try (FileOutputStream fos = new FileOutputStream(f, false)) {
            fos.write(text.getBytes(StandardCharsets.UTF_8));
        }
    }

    private static String randomPassword() {
        byte[] b = new byte[18];
        random.nextBytes(b);
        return Base64.encodeToString(b, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private static int freePort() throws IOException {
        ServerSocket ss = new ServerSocket(0, 1, InetAddress.getByName("127.0.0.1"));
        try {
            return ss.getLocalPort();
        } finally {
            ss.close();
        }
    }

    private static void startProcess() throws Exception {
        if (!isInstalled()) throw new IOException("Linux не установлен");
        ApplicationInfo ai = app.getApplicationInfo();
        File nativeDir = new File(ai.nativeLibraryDir);
        String proot = new File(nativeDir, "libproot.so").getAbsolutePath();
        String loader = new File(nativeDir, "libprootloader.so").getAbsolutePath();
        String talloc = new File(nativeDir, "libtalloc.so").getAbsolutePath();
        String shmem = new File(nativeDir, "libandroid-shmem.so").getAbsolutePath();
        for (String p : new String[]{proot, loader, talloc, shmem}) {
            if (!new File(p).exists()) throw new IOException("Не найден компонент proot: " + p);
        }

        port = freePort();
        password = randomPassword();
        opencodeVersion = "";
        if (!prootTmpDir.exists()) prootTmpDir.mkdirs();

        workDir = "/root";
        if (hasAllFilesAccess()) {
            // Ограничиваем watcher OpenCode папкой проекта, чтобы не сканировать всю общую память.
            File project = new File("/storage/emulated/0/LoliCode");
            File shared = new File("/storage/emulated/0");
            if (project.isDirectory() && project.canRead()) workDir = project.getAbsolutePath();
            else if (shared.isDirectory() && shared.canRead()) workDir = shared.getAbsolutePath();
        }

        // Каталог вложений чата: хост-кэш приложения монтируется внутрь rootfs,
        // чтобы OpenCode мог читать выбранные пользователем файлы по file:// URL.
        File attachHost = attachmentsDir();
        if (!attachHost.exists()) attachHost.mkdirs();
        File attachGuest = new File(rootfsDir, "root/.loli-attachments");
        if (!attachGuest.exists()) attachGuest.mkdirs();

        // Свой OpenCode-конфиг с пользовательскими провайдерами пишется до запуска сервера.
        writeOpencodeConfig();

        List<String> cmd = new ArrayList<String>();
        cmd.add(proot);
        cmd.add("--kill-on-exit");
        cmd.add("-0");
        cmd.add("--link2symlink");
        cmd.add("-r");
        cmd.add(rootfsDir.getAbsolutePath());
        cmd.add("-b");
        cmd.add("/dev");
        cmd.add("-b");
        cmd.add("/proc");
        cmd.add("-b");
        cmd.add("/sys");
        cmd.add("-b");
        cmd.add("/storage");
        cmd.add("-b");
        cmd.add("/sdcard");
        cmd.add("-b");
        cmd.add(attachHost.getAbsolutePath() + ":" + ATTACHMENTS_GUEST);
        cmd.add("-w");
        cmd.add(workDir);
        cmd.add("/usr/bin/env");
        cmd.add("-i");
        cmd.add("HOME=/root");
        cmd.add("PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin");
        cmd.add("TMPDIR=/tmp");
        cmd.add("LANG=C.UTF-8");
        cmd.add("TERM=xterm-256color");
        // Без этого OpenCode останавливает инструменты (write/edit/bash/внешние папки)
        // и ждёт подтверждения, которого в мобильном интерфейсе нет.
        cmd.add("OPENCODE_PERMISSION={\"*\":\"allow\"}");
        cmd.add("OPENCODE_SERVER_USERNAME=opencode");
        cmd.add("OPENCODE_SERVER_PASSWORD=" + password);
        cmd.add("/usr/local/bin/opencode");
        cmd.add("serve");
        cmd.add("--hostname");
        cmd.add("127.0.0.1");
        cmd.add("--port");
        cmd.add(String.valueOf(port));

        ProcessBuilder pb = new ProcessBuilder(cmd);
        pb.directory(app.getFilesDir());
        pb.redirectErrorStream(true);
        pb.environment().put("PROOT_TMP_DIR", prootTmpDir.getAbsolutePath());
        pb.environment().put("PROOT_LOADER", loader);
        pb.environment().put("LD_LIBRARY_PATH", nativeDir.getAbsolutePath());

        Process p = pb.start();
        proc = p;
        Thread reader = new Thread(new Runnable() {
            @Override public void run() {
                readProcessOutput(p);
            }
        }, "loli-opencode-log");
        reader.setDaemon(true);
        reader.start();
        addLog("proot запущен, порт " + port + ", папка " + workDir);
    }

    private static boolean hasAllFilesAccess() {
        if (app == null) return false;
        if (Build.VERSION.SDK_INT >= 30) {
            return Environment.isExternalStorageManager();
        }
        return app.checkSelfPermission(Manifest.permission.WRITE_EXTERNAL_STORAGE)
                == PackageManager.PERMISSION_GRANTED;
    }

    private static void readProcessOutput(Process p) {
        try (BufferedReader br = new BufferedReader(new InputStreamReader(p.getInputStream(), StandardCharsets.UTF_8))) {
            String line;
            while ((line = br.readLine()) != null) {
                addLog(line);
            }
        } catch (Exception ignored) {}
    }

    private static void waitServerReady() throws Exception {
        long deadline = System.currentTimeMillis() + 90000L;
        Exception last = null;
        while (System.currentTimeMillis() < deadline) {
            if (!isProcessAlive()) {
                throw new IOException("OpenCode завершил работу. " + tailLogs());
            }
            try {
                if (pingServer() == 200) return;
            } catch (Exception e) {
                last = e;
            }
            Thread.sleep(500L);
        }
        throw new IOException("OpenCode не ответил за 90 секунд. " + tailLogs(), last);
    }

    private static String tailLogs() {
        synchronized (logs) {
            int from = Math.max(0, logs.size() - 5);
            StringBuilder sb = new StringBuilder();
            for (int i = from; i < logs.size(); i++) {
                if (sb.length() > 0) sb.append(" | ");
                sb.append(logs.get(i));
            }
            return sb.toString();
        }
    }

    static String basicAuth() {
        return "Basic " + Base64.encodeToString(("opencode:" + password).getBytes(StandardCharsets.UTF_8),
                Base64.NO_WRAP);
    }

    private static int pingServer() throws IOException {
        HttpURLConnection c = null;
        try {
            URL url = new URL("http://127.0.0.1:" + port + "/global/health");
            c = (HttpURLConnection) url.openConnection();
            c.setConnectTimeout(1500);
            c.setReadTimeout(2500);
            c.setRequestMethod("GET");
            c.setRequestProperty("Authorization", basicAuth());
            int code = c.getResponseCode();
            if (code == 200) {
                String body = readAll(c.getInputStream());
                try {
                    JSONObject j = new JSONObject(body);
                    if (j.has("version")) opencodeVersion = j.optString("version", "");
                } catch (Exception ignored) {}
            }
            return code;
        } finally {
            if (c != null) c.disconnect();
        }
    }

    static void stop() {
        stopProcess();
        state = isInstalled() ? "stopped" : "not_installed";
        message = isInstalled() ? "Linux остановлен" : "Linux ещё не установлен";
        emitStatus();
    }

    private static void stopProcess() {
        Process p = proc;
        proc = null;
        if (p != null) {
            p.destroy();
            try {
                if (!p.waitFor(1500, java.util.concurrent.TimeUnit.MILLISECONDS)) {
                    p.destroyForcibly();
                }
            } catch (Exception e) {
                p.destroyForcibly();
            }
        }
        port = 0;
        password = "";
    }

    static void clearRuntime() {
        stop();
        // Не удаляем installed rootfs из настроек без явного подтверждения: метод пока не используется UI.
    }

    /** Асинхронный HTTP-запрос к локальному серверу OpenCode. */
    static void request(final int reqId, final String method, final String path, final String body) {
        final String p = path == null ? "/" : (path.startsWith("/") ? path : "/" + path);
        final String m = method == null ? "GET" : method.toUpperCase();
        pool.execute(new Runnable() {
            @Override public void run() {
                final long started = System.currentTimeMillis();
                JSONObject event = new JSONObject();
                try {
                    event.put("id", reqId);
                    if (!isRunning()) {
                        throw new IOException("Linux/OpenCode ещё не запущены");
                    }
                    URL url = new URL("http://127.0.0.1:" + port + p);
                    HttpURLConnection c = (HttpURLConnection) url.openConnection();
                    c.setConnectTimeout(5000);
                    // /provider — единственный тяжёлый ответ (~8.5 МБ), остальным запросам
                    // долгий таймаут вреден: зависший запрос должен ошибкой вернуться в UI.
                    c.setReadTimeout(p.startsWith("/provider") ? 180000 : 60000);
                    c.setRequestMethod(m);
                    c.setRequestProperty("Authorization", basicAuth());
                    c.setRequestProperty("Accept", "application/json");
                    if (body != null) {
                        c.setDoOutput(true);
                        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                        c.setFixedLengthStreamingMode(bytes.length);
                        try (OutputStream os = c.getOutputStream()) {
                            os.write(bytes);
                        }
                    }
                    int code = c.getResponseCode();
                    InputStream is = code >= 400 ? c.getErrorStream() : c.getInputStream();
                    String resp = is == null ? "" : readAll(is);
                    if (is != null) is.close();
                    if (code >= 200 && code < 300 && p.startsWith("/provider")) {
                        resp = slimProvider(resp);
                    }
                    event.put("status", code);
                    event.put("body", resp);
                    long ms = System.currentTimeMillis() - started;
                    if (code >= 400) {
                        addLog("OpenCode " + m + " " + p + " -> " + code + " (" + ms + " мс): "
                                + shorten(resp, 220));
                    } else if (!"GET".equals(m)) {
                        addLog("OpenCode " + m + " " + p + " -> " + code + " (" + ms + " мс)");
                    }
                    if (code == 200 && p.contains("/global/health")) {
                        try {
                            JSONObject j = new JSONObject(resp);
                            if (j.has("version")) opencodeVersion = j.optString("version", "");
                        } catch (Exception ignored) {}
                    }
                } catch (Exception e) {
                    String msg = e.getMessage() == null ? e.toString() : e.getMessage();
                    try {
                        event.put("id", reqId);
                        event.put("status", 0);
                        event.put("body", "");
                        event.put("error", msg);
                    } catch (Exception ignored) {}
                    addLog("Ошибка OpenCode " + m + " " + p + ": " + msg);
                }
                MainActivity.emitToWeb("opencodeResponse", event);
            }
        });
    }

    /** /provider у OpenCode 1.19.6 весит ~8.5 МБ — WebView такое не переваривает.
     *  Оставляем бесплатного провайдера opencode и добавленных пользователем (source=config),
     *  у моделей — только id/name/возможности. */
    private static String slimProvider(String resp) {
        try {
            JSONObject root = new JSONObject(resp);
            JSONObject out = new JSONObject();
            JSONArray all = new JSONArray();
            JSONArray src = root.optJSONArray("all");
            if (src != null) {
                for (int i = 0; i < src.length(); i++) {
                    JSONObject pv = src.optJSONObject(i);
                    if (pv == null) continue;
                    String pid = pv.optString("id", "");
                    String source = pv.optString("source", "");
                    if (!"opencode".equals(pid) && !"config".equals(source)) continue;
                    JSONObject modelsIn = pv.optJSONObject("models");
                    JSONObject modelsOut = new JSONObject();
                    if (modelsIn != null) {
                        List<String> ids = new ArrayList<String>();
                        java.util.Iterator<String> it = modelsIn.keys();
                        while (it.hasNext()) ids.add(it.next());
                        java.util.Collections.sort(ids);
                        for (String id : ids) {
                            JSONObject m = modelsIn.optJSONObject(id);
                            JSONObject m2 = new JSONObject();
                            m2.put("id", id);
                            String name = m == null ? "" : m.optString("name", "");
                            m2.put("name", name.length() > 0 ? name : id);
                            JSONObject capsIn = m == null ? null : m.optJSONObject("capabilities");
                            JSONObject caps = new JSONObject();
                            if (capsIn != null) {
                                caps.put("reasoning", capsIn.optBoolean("reasoning", false));
                                caps.put("toolcall", capsIn.optBoolean("toolcall", true));
                            }
                            m2.put("capabilities", caps);
                            modelsOut.put(id, m2);
                        }
                    }
                    JSONObject pvOut = new JSONObject();
                    pvOut.put("id", pid);
                    pvOut.put("name", pv.optString("name", "opencode".equals(pid) ? "OpenCode" : pid));
                    pvOut.put("models", modelsOut);
                    all.put(pvOut);
                }
            }
            out.put("all", all);
            return out.toString();
        } catch (Exception e) {
            addLog("Не удалось сократить ответ /provider: " + e.getMessage());
            return "{\"all\":[]}";
        }
    }

    private static String shorten(String s, int max) {
        if (s == null) return "";
        s = s.replace('\n', ' ').replace('\r', ' ').trim();
        return s.length() <= max ? s : s.substring(0, max) + "…";
    }

    private static String readAll(InputStream in) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16384];
        int r;
        while ((r = in.read(buf)) != -1) bos.write(buf, 0, r);
        return new String(bos.toByteArray(), StandardCharsets.UTF_8);
    }

    // ------------------------- tar.gz extractor -------------------------

    private static void extractTar(InputStream in, File dest, String onlySuffix, File onlyOut) throws IOException {
        byte[] block = new byte[512];
        byte[] zero = new byte[512];
        String longName = null;
        String longLink = null;
        String paxPath = null;
        String paxLink = null;
        long paxSize = -1;
        int entries = 0;
        File[] processed = dest.isDirectory() ? dest.listFiles() : null;

        while (true) {
            if (!readFullyOrEof(in, block)) break;
            if (isZeroBlock(block)) break;

            String name = cstr(block, 0, 100);
            int mode = (int) parseOctal(block, 100, 8, 0644);
            long size = parseOctal(block, 124, 12, 0);
            char type = (char) (block[156] & 0xFF);
            String link = cstr(block, 157, 100);
            String magic = cstr(block, 257, 6);
            if (magic.startsWith("ustar") && cstr(block, 345, 155).length() > 0) {
                name = cstr(block, 345, 155) + "/" + name;
            }

            if (type == 'L') {
                longName = new String(readTarData(in, size), StandardCharsets.UTF_8);
                continue;
            }
            if (type == 'K') {
                longLink = new String(readTarData(in, size), StandardCharsets.UTF_8);
                continue;
            }
            if (type == 'x' || type == 'g') {
                byte[] data = readTarData(in, size);
                String text = new String(data, StandardCharsets.UTF_8);
                for (String rec : text.split("\n")) {
                    int sp = rec.indexOf(' ');
                    if (sp <= 0) continue;
                    String kv = rec.substring(sp + 1);
                    int eq = kv.indexOf('=');
                    if (eq <= 0) continue;
                    String k = kv.substring(0, eq);
                    String v = kv.substring(eq + 1);
                    if ("path".equals(k)) paxPath = v;
                    else if ("linkpath".equals(k)) paxLink = v;
                    else if ("size".equals(k)) {
                        try { paxSize = Long.parseLong(v.trim()); } catch (Exception ignored) {}
                    }
                }
                continue;
            }

            if (longName != null) name = longName;
            if (longLink != null) link = longLink;
            if (paxPath != null) name = paxPath;
            if (paxLink != null) link = paxLink;
            if (paxSize >= 0) size = paxSize;
            longName = null;
            longLink = null;
            paxPath = null;
            paxLink = null;
            paxSize = -1;

            String clean = sanitizeName(name);
            if (clean == null) {
                skipTarData(in, size);
                continue;
            }

            boolean matched = onlySuffix == null || clean.endsWith(onlySuffix);
            if (matched && onlySuffix == null) {
                File out = new File(dest, clean);
                String canon = out.getCanonicalPath();
                String destCanon = dest.getCanonicalPath();
                if (!canon.equals(destCanon) && !canon.startsWith(destCanon + File.separator)) {
                    skipTarData(in, size);
                    continue;
                }
                if (type == '5') {
                    if (!out.isDirectory() && !out.mkdirs() && !out.isDirectory()) {
                        throw new IOException("Не удалось создать папку " + clean);
                    }
                    try { Os.chmod(out.getAbsolutePath(), mode & 0777); } catch (Exception ignored) {}
                    skipTarData(in, size);
                } else if (type == '0' || type == '\0' || type == '7') {
                    mkParents(out);
                    deleteIfExists(out);
                    try (OutputStream os = new FileOutputStream(out)) {
                        copyLimited(in, os, size);
                    }
                    skipPadding(in, size);
                    try { Os.chmod(out.getAbsolutePath(), mode & 0777); } catch (Exception ignored) {}
                } else if (type == '2') {
                    mkParents(out);
                    deleteIfExists(out);
                    try {
                        Os.symlink(link, out.getAbsolutePath());
                    } catch (Exception e) {
                        throw new IOException("Не удалось создать ссылку " + clean + ": " + e.getMessage());
                    }
                    skipTarData(in, size);
                } else if (type == '1') {
                    mkParents(out);
                    deleteIfExists(out);
                    File target = new File(dest, sanitizeName(link));
                    try {
                        Os.link(target.getAbsolutePath(), out.getAbsolutePath());
                    } catch (Exception e) {
                        // редкий случай: пропускаем жесткую ссылку
                    }
                    skipTarData(in, size);
                } else {
                    skipTarData(in, size);
                }
            } else if (matched && onlySuffix != null) {
                if (type == '0' || type == '\0' || type == '7') {
                    mkParents(onlyOut);
                    deleteIfExists(onlyOut);
                    try (OutputStream os = new FileOutputStream(onlyOut)) {
                        copyLimited(in, os, size);
                    }
                    skipPadding(in, size);
                } else {
                    skipTarData(in, size);
                }
            } else {
                skipTarData(in, size);
            }

            entries++;
            if (entries % 200 == 0) emitProgress(onlySuffix == null ? "rootfs" : "opencode", entries);
        }
        if (onlySuffix != null && (onlyOut == null || !onlyOut.isFile())) {
            throw new IOException("В архиве нет файла *" + onlySuffix);
        }
        emitProgress(onlySuffix == null ? "rootfs" : "opencode", entries);
    }

    private static String sanitizeName(String name) {
        if (name == null) return null;
        String n = name.replace('\\', '/');
        while (n.startsWith("./")) n = n.substring(2);
        if (n.isEmpty() || n.equals(".")) return null;
        if (n.startsWith("/")) return null;
        String[] parts = n.split("/");
        for (String p : parts) {
            if (p.equals("..")) return null;
        }
        return n;
    }

    private static void mkParents(File f) throws IOException {
        File parent = f.getParentFile();
        if (parent != null && !parent.exists() && !parent.mkdirs() && !parent.isDirectory()) {
            throw new IOException("Не удалось создать папку " + parent);
        }
    }

    private static void deleteIfExists(File f) throws IOException {
        if (f.exists() && !f.delete() && !f.isDirectory()) {
            throw new IOException("Не удалось перезаписать " + f.getName());
        }
    }

    private static byte[] readTarData(InputStream in, long size) throws IOException {
        if (size > 16 * 1024 * 1024) throw new IOException("Слишком большой заголовок tar");
        ByteArrayOutputStream bos = new ByteArrayOutputStream((int) Math.max(16, size));
        copyLimited(in, bos, size);
        skipPadding(in, size);
        return bos.toByteArray();
    }

    private static void skipTarData(InputStream in, long size) throws IOException {
        skipFully(in, size);
        skipPadding(in, size);
    }

    private static void skipPadding(InputStream in, long size) throws IOException {
        long pad = (512 - (size % 512)) % 512;
        if (pad > 0) skipFully(in, pad);
    }

    private static void copyLimited(InputStream in, OutputStream out, long size) throws IOException {
        byte[] buf = new byte[65536];
        long left = size;
        while (left > 0) {
            int want = (int) Math.min(buf.length, left);
            int r = in.read(buf, 0, want);
            if (r < 0) throw new IOException("Неожиданный конец архива");
            out.write(buf, 0, r);
            left -= r;
        }
    }

    private static void skipFully(InputStream in, long size) throws IOException {
        long left = size;
        byte[] buf = new byte[32768];
        while (left > 0) {
            int r = in.read(buf, 0, (int) Math.min(buf.length, left));
            if (r < 0) throw new IOException("Неожиданный конец архива");
            left -= r;
        }
    }

    private static boolean readFullyOrEof(InputStream in, byte[] block) throws IOException {
        int off = 0;
        while (off < block.length) {
            int r = in.read(block, off, block.length - off);
            if (r < 0) {
                if (off == 0) return false;
                throw new IOException("Обрезанный tar-архив");
            }
            off += r;
        }
        return true;
    }

    private static boolean isZeroBlock(byte[] b) {
        for (byte x : b) if (x != 0) return false;
        return true;
    }

    private static String cstr(byte[] b, int off, int len) {
        int end = off;
        int max = Math.min(b.length, off + len);
        while (end < max && b[end] != 0) end++;
        return new String(b, off, end - off, StandardCharsets.UTF_8);
    }

    private static long parseOctal(byte[] b, int off, int len, long def) {
        String s = cstr(b, off, len).trim();
        if (s.isEmpty()) return def;
        try {
            return Long.parseLong(s, 8);
        } catch (Exception e) {
            return def;
        }
    }
}
