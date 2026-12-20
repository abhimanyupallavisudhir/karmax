package io.tavya.app;

import android.content.Context;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Sign-ins of accounts removed here that tavya has not yet heard end (wiki
 * features/apps-multi-account § Remove): removed while offline, an account would
 * stay signed in on the server, and its notifications keep coming, until its
 * session ages out. Each entry keeps only what it takes to end it: the device
 * token (revoking it revokes the app grant, which ends its console session), or,
 * for a sign-in without one, the session's Cookie header for /api/logout.
 *
 * An entry goes once tavya answered (any status below 500: revoked, or already
 * gone); otherwise it is tried again (RevocationWorker: when online, with
 * backoff, and at every start). Kept encrypted with the device token's Keystore
 * key, in this app's private preferences.
 */
final class PendingRevocations {

    /** Where the list is kept, as JSON: sealed preferences in the app, a string in tests. */
    interface Storage {
        String read();
        void write(String json);
    }

    /** POSTs `body` to `path` on tavya and answers its HTTP status; IOException when it could not be reached. */
    interface Sender {
        int post(String path, String type, String body, String cookie) throws IOException;
    }

    static final class Entry {
        String refresh;
        String cookie;
    }

    private static final String PREFS = "tavya-revocations";
    private static final String ENTRY = "pending";
    private static PendingRevocations shared;

    static synchronized PendingRevocations of(Context context) {
        if (shared == null) {
            Context app = context.getApplicationContext();
            shared = new PendingRevocations(new Storage() {
                @Override public String read() {
                    String stored = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(ENTRY, null);
                    return stored == null ? null : DeviceToken.open(stored);
                }
                @Override public void write(String json) {
                    app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(ENTRY, DeviceToken.seal(json)).commit();
                }
            });
        }
        return shared;
    }

    private final Storage storage;
    private final List<Entry> entries = new ArrayList<>();
    /** One flush at a time; adding never waits for one. */
    private final Object flushing = new Object();

    PendingRevocations(Storage storage) {
        this.storage = storage;
        String text = storage.read();
        try {
            JSONArray list = text == null ? new JSONArray() : new JSONArray(text);
            for (int i = 0; i < list.length(); i++) {
                JSONObject item = list.optJSONObject(i);
                if (item == null) continue;
                Entry e = new Entry();
                e.refresh = item.optString("refresh", "").isEmpty() ? null : item.optString("refresh");
                e.cookie = item.optString("cookie", "").isEmpty() ? null : item.optString("cookie");
                if (e.refresh != null || e.cookie != null) entries.add(e);
            }
        } catch (JSONException ignored) {
            // Unreadable: nothing to retry.
        }
    }

    /** A removed account's sign-in to end: its device token, else its session cookie. */
    synchronized void add(String refresh, String cookie) {
        Entry e = new Entry();
        e.refresh = refresh != null && !refresh.isEmpty() ? refresh : null;
        e.cookie = e.refresh == null && cookie != null && !cookie.isEmpty() ? cookie : null;
        if (e.refresh == null && e.cookie == null) return;
        entries.add(e);
        save();
    }

    synchronized int size() { return entries.size(); }

    /** Try every entry; true when none is left. */
    boolean flush(Sender sender) {
        synchronized (flushing) {
            List<Entry> now;
            synchronized (this) { now = new ArrayList<>(entries); }
            for (Entry e : now) {
                boolean ended;
                try {
                    int status = e.refresh != null
                        ? sender.post("/oauth/revoke", "application/x-www-form-urlencoded",
                            "token=" + URLEncoder.encode(e.refresh, "UTF-8") + "&token_type_hint=refresh_token", null)
                        : sender.post("/api/logout", "application/json", "{}", e.cookie);
                    ended = status > 0 && status < 500;
                } catch (IOException offline) {
                    ended = false;
                }
                if (ended) synchronized (this) { entries.remove(e); save(); }
            }
            synchronized (this) { return entries.isEmpty(); }
        }
    }

    private void save() {
        JSONArray list = new JSONArray();
        try {
            for (Entry e : entries) {
                JSONObject item = new JSONObject();
                if (e.refresh != null) item.put("refresh", e.refresh);
                if (e.cookie != null) item.put("cookie", e.cookie);
                list.put(item);
            }
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
        storage.write(list.toString());
    }

    /** The Sender for tavya at `origin`. */
    static Sender http(String origin) {
        String base = origin.replaceAll("/+$", "");
        return (path, type, body, cookie) -> {
            HttpURLConnection connection = (HttpURLConnection) new URL(base + path).openConnection();
            try {
                connection.setRequestMethod("POST");
                connection.setInstanceFollowRedirects(false);
                connection.setConnectTimeout(10_000);
                connection.setReadTimeout(10_000);
                connection.setRequestProperty("content-type", type);
                if (cookie != null) {
                    connection.setRequestProperty("Cookie", cookie);
                    connection.setRequestProperty("origin", base);
                }
                connection.setDoOutput(true);
                try (OutputStream out = connection.getOutputStream()) { out.write(body.getBytes(StandardCharsets.UTF_8)); }
                return connection.getResponseCode();
            } finally {
                connection.disconnect();
            }
        };
    }
}
