package io.tavya.app;

import android.content.Context;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import io.tavya.app.backup.Device;
import io.tavya.app.backup.Engine;
import io.tavya.app.backup.RecordStore;
import io.tavya.app.backup.Server;
import io.tavya.app.backup.Settings;
import io.tavya.app.backup.SignedOut;
import io.tavya.app.backup.Status;
import io.tavya.app.backup.Tokens;
import io.tavya.app.backup.UrlHttp;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.io.ByteArrayOutputStream;
import java.io.FileInputStream;
import java.util.ArrayList;
import java.util.List;
import java.util.TimeZone;

/**
 * Camera backup on Android (wiki features/project-files § Camera backup): the
 * device's settings, its record and its status line, and one run of the shared
 * engine (io.tavya.app.backup) at a time over MediaStore, as the signed-in
 * person (the device token, TavyaServer). WorkManager runs it in the
 * background (CameraBackupWorker); the console sets it up and reads its status
 * through TavyaCameraBackupPlugin.
 *
 * Everything lives in no-backup files (never in a backup): settings.json,
 * status.json, records-<project>.log and slot.
 *
 * With several accounts (wiki features/apps-multi-account) the backup is the
 * account's that turned it on (`slot`; none = `default`, the one account of
 * before): its runs use that account's device token, whichever account is in
 * front, and stop when it signs out. The other accounts' consoles see it off
 * (TavyaCameraBackupPlugin).
 */
final class CameraBackup {

    interface Listener { void changed(Status status); }

    private static final Object RUN = new Object();
    private static final List<Listener> listeners = new ArrayList<>();
    private static volatile boolean running;
    private static volatile Engine current;

    private CameraBackup() {}

    static File dir(Context context) {
        File dir = new File(context.getNoBackupFilesDir(), "camera-backup");
        dir.mkdirs();
        return dir;
    }

    static synchronized Settings settings(Context context) {
        return Settings.fromJson(read(new File(dir(context), "settings.json")));
    }

    static synchronized void save(Context context, Settings settings) {
        write(new File(dir(context), "settings.json"), settings.toJson(), true);
    }

    static Status status(Context context) {
        Status status = Status.fromJson(read(new File(dir(context), "status.json")));
        if (!settings(context).enabled) { status = new Status(); status.state = "off"; }
        return status;
    }

    static void listen(Listener listener) { synchronized (listeners) { listeners.add(listener); } }

    static void unlisten(Listener listener) { synchronized (listeners) { listeners.remove(listener); } }

    private static void publish(Context context, Status status) {
        write(new File(dir(context), "status.json"), status.toJson(), false);
        List<Listener> now;
        synchronized (listeners) { now = new ArrayList<>(listeners); }
        for (Listener l : now) l.changed(status);
    }

    static boolean running() { return running; }

    /** Stops the run in progress between files (WorkManager stopped its job): what was sent is still written. */
    static void cancel() { Engine engine = current; if (engine != null) engine.cancel(); }

    /** The account (slot) the backup belongs to. */
    static synchronized String ownerSlot(Context context) {
        String slot = read(new File(dir(context), "slot"));
        slot = slot == null ? "" : slot.trim();
        return Accounts.SLOT.matcher(slot).matches() ? slot : Accounts.DEFAULT;
    }

    static synchronized void setOwnerSlot(Context context, String slot) {
        write(new File(dir(context), "slot"), slot, true);
    }

    /** The owner's device token's grant (`tvr_<grant>.<secret>`; it stays the same as the secret rotates), or null when signed out. */
    static String currentGrant(Context context) {
        String token = DeviceToken.read(context, ownerSlot(context));
        if (token == null || !token.startsWith("tvr_")) return null;
        int dot = token.indexOf('.');
        return dot > 4 ? token.substring(4, dot) : null;
    }

    /** Forgets this device's record, settings and status (another person signed in here). */
    static void reset(Context context) {
        synchronized (RUN) {
            File[] files = dir(context).listFiles();
            if (files != null) for (File f : files) f.delete();
        }
        CameraBackupWorker.cancel(context);
    }

    /**
     * One run until `deadline` (wall clock), at most one at a time in this
     * process: a second caller waits for the first and then runs (a photo taken
     * meanwhile is seen).
     */
    static Status run(Context context, long deadline, boolean manual) throws IOException {
        Context app = context.getApplicationContext();
        synchronized (RUN) {
            running = true;
            try {
                Settings settings = settings(app);
                if (!settings.enabled || settings.projectId == null) {
                    Status off = new Status();
                    publish(app, off);
                    return off;
                }
                TavyaServer tavya = TavyaServer.forSlot(app, ownerSlot(app));
                Tokens tokens = new Tokens() {
                    @Override public String token() throws IOException {
                        try { return tavya.accessToken(); }
                        catch (TavyaServer.SignedOut e) { throw new SignedOut(e.getMessage()); }
                    }
                    @Override public void forget() { tavya.forget(); }
                    @Override public String account() { return currentGrant(app); }
                };
                try (RecordStore store = new RecordStore(new File(dir(app), "records-" + safe(settings.projectId) + ".log"))) {
                    Server server = new Server(new UrlHttp(), tavya.origin(), settings.projectId, settings.organizationId, tokens);
                    Engine engine = new Engine(settings, store, new MediaStoreLibrary(app, settings.cameraOnly), server, device(app), s -> publish(app, s));
                    current = engine;
                    Status status;
                    try { status = engine.run(deadline, manual); } finally { current = null; }
                    publish(app, status);
                    return status;
                }
            } finally {
                running = false;
            }
        }
    }

    static Device device(Context context) {
        return new Device() {
            @Override public long now() { return System.currentTimeMillis(); }
            @Override public TimeZone zone() { return TimeZone.getDefault(); }
            @Override public boolean onAllowedNetwork(boolean wifiOnly) {
                ConnectivityManager connectivity = context.getSystemService(ConnectivityManager.class);
                Network network = connectivity == null ? null : connectivity.getActiveNetwork();
                NetworkCapabilities caps = network == null ? null : connectivity.getNetworkCapabilities(network);
                if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) return false;
                return !wifiOnly || caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED);
            }
            @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(ms); }
        };
    }

    private static String safe(String id) { return id.replaceAll("[^A-Za-z0-9_-]", "_"); }

    private static String read(File file) {
        if (!file.exists()) return null;
        try (FileInputStream in = new FileInputStream(file); ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            for (int n; (n = in.read(buffer)) > 0; ) out.write(buffer, 0, n);
            return out.toString("UTF-8");
        } catch (IOException e) {
            return null;
        }
    }

    /** Temp file + rename: a kill never leaves half a file (settings also survive a power cut: `sync`). */
    private static void write(File file, String text, boolean sync) {
        File temp = new File(file.getPath() + ".tmp");
        try (FileOutputStream out = new FileOutputStream(temp)) {
            out.write(text.getBytes(StandardCharsets.UTF_8));
            if (sync) out.getFD().sync();
        } catch (IOException e) {
            return;
        }
        temp.renameTo(file);
    }
}
