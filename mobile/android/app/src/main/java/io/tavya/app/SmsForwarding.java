package io.tavya.app;

import android.content.ComponentName;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.regex.Pattern;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Codes texted to this phone reach the person's tasks (wiki features/sms-codes).
 *
 * Off until the person switches it on in the console (TavyaSms.enable): then the
 * phone's sms token (tvs_…, whose only power is "submit a text"; revocable from
 * Profile → Agents) is kept sealed with the Keystore key, and SmsReceiver, which
 * Android does not even wake before that, forwards the texts that may hold a
 * one-time code to POST /api/sms. tavya keeps only a code, only while the person
 * is asked for one, and drops everything else unstored; the phone keeps nothing.
 * The person still receives every text: this only reads them.
 */
final class SmsForwarding {

    static final String PATH = "/api/sms";
    private static final String PREFS = "tavya-sms";
    private static final String ENTRY = "forwarding";

    /** What tavya accepts in one text (src/domain/sms-codes.ts SMS_TEXT_MAX): a longer one is no code text. */
    static final int TEXT_MAX = 480;

    /**
     * A word that names a code, as the server's (src/domain/sms-codes.ts CODE_WORDS). The phone sends only texts
     * that have one and a digit (or "code: X1Y2"): the server decides what is a code; this keeps every other text
     * (a friend's message, a bank balance) on the phone. \p{L}/\p{N} are Unicode classes on their own; Android's
     * ICU regex refuses Pattern.UNICODE_CHARACTER_CLASS (CANON_EQ too) at runtime, which the JVM tests can't see.
     */
    static final Pattern CODE_WORDS = Pattern.compile(
        "(?<![\\p{L}\\p{N}])(?:codes?|otp|passcode|pass code|pin|verification|verify|verif[a-zé]*|one[- ]time|2fa|mfa|código|codigo|kod|kode"
            + "|bestätigungscode|sicherheitscode|anmeldecode|zugangscode|einmalcode|verificatiecode|bevestigingscode|код|验证码|驗證碼|認証|인증)(?![\\p{L}\\p{N}])",
        Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE);
    private static final Pattern DIGIT = Pattern.compile("\\d");
    private static final Pattern NAMED_CODE = Pattern.compile("(?:code|otp)\\s*(?:is|:)\\s*[A-Za-z0-9]{4,10}", Pattern.CASE_INSENSITIVE);

    private SmsForwarding() {}

    /** Whether this text may hold a one-time code, so it goes to tavya (which decides); every other text stays here. */
    static boolean worthSending(String text) {
        if (text == null || text.isEmpty() || text.length() > TEXT_MAX) return false;
        if (!CODE_WORDS.matcher(text).find()) return false;
        return DIGIT.matcher(text).find() || NAMED_CODE.matcher(text).find();
    }

    /** The body POST /api/sms reads: the text and who sent it (its number or a name such as "Google"), for matching an ask. */
    static String body(String from, String text) {
        try {
            JSONObject body = new JSONObject().put("text", text);
            if (from != null && !from.isEmpty()) body.put("from", from);
            return body.toString();
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    /** Switched on: the phone's sms token and its device id. */
    static final class Settings {
        final String token;
        final String deviceId;

        Settings(String token, String deviceId) {
            this.token = token;
            this.deviceId = deviceId;
        }
    }

    /** Where the switched-on settings live (the app's private preferences, sealed; a map in tests). */
    interface Storage {
        String read();
        void write(String sealed);
    }

    /** One POST: its HTTP status. */
    interface Sender {
        int post(String url, String token, String json) throws IOException;
    }

    /** What forwarding one text did. */
    enum Outcome { NOT_SENT, SENT, FORGOTTEN, FAILED }

    static boolean validToken(String token) {
        return token != null && token.matches("tvs_[A-Za-z0-9_-]{20,}");
    }

    static String seal(Settings settings) {
        try {
            return DeviceToken.seal(new JSONObject().put("token", settings.token).put("deviceId", settings.deviceId).toString());
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    static Settings unseal(String sealed) {
        if (sealed == null) return null;
        String json = DeviceToken.open(sealed);
        if (json == null) return null;
        try {
            JSONObject read = new JSONObject(json);
            String token = read.optString("token");
            return validToken(token) ? new Settings(token, read.optString("deviceId", null)) : null;
        } catch (JSONException e) {
            return null;
        }
    }

    /**
     * Forward one text: only one that may hold a code, only while switched on. tavya answering 401 means the
     * phone was removed from the person's list (or set up again): forwarding turns itself off.
     */
    static Outcome forward(Settings settings, String url, String from, String text, Sender sender, Runnable forget) {
        if (settings == null || !worthSending(text)) return Outcome.NOT_SENT;
        try {
            int status = sender.post(url, settings.token, body(from, text));
            if (status == 401) {
                forget.run();
                return Outcome.FORGOTTEN;
            }
            return status >= 200 && status < 300 ? Outcome.SENT : Outcome.FAILED;
        } catch (IOException e) {
            // Offline: the code stays in the person's Messages, and the ask still rings them.
            return Outcome.FAILED;
        }
    }

    // ── On the phone ─────────────────────────────────────────────────────────

    static Storage storage(Context context) {
        SharedPreferences prefs = context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
        return new Storage() {
            @Override public String read() { return prefs.getString(ENTRY, null); }
            @Override public void write(String sealed) {
                if (sealed == null) prefs.edit().remove(ENTRY).commit();
                else prefs.edit().putString(ENTRY, sealed).commit();
            }
        };
    }

    static synchronized Settings settings(Context context) {
        String sealed = storage(context).read();
        Settings settings = unseal(sealed);
        // A restored backup or a reset Keystore: the token is gone, so is forwarding.
        if (sealed != null && settings == null) disable(context);
        return settings;
    }

    static synchronized void enable(Context context, String token, String deviceId) {
        if (!validToken(token)) throw new IllegalArgumentException("not a phone's sms token");
        storage(context).write(seal(new Settings(token, deviceId)));
        receiver(context, true);
    }

    static synchronized void disable(Context context) {
        storage(context).write(null);
        receiver(context, false);
    }

    /** SmsReceiver is off in the manifest; Android wakes the app for texts only while forwarding is on. */
    static void receiver(Context context, boolean on) {
        try {
            context.getPackageManager().setComponentEnabledSetting(new ComponentName(context, SmsReceiver.class),
                on ? PackageManager.COMPONENT_ENABLED_STATE_ENABLED : PackageManager.COMPONENT_ENABLED_STATE_DEFAULT, PackageManager.DONT_KILL_APP);
        } catch (IllegalArgumentException e) {
            // A build without it (build.gradle tavyaSms): nothing to switch.
            if (on) throw e;
        }
    }

    static String url(Context context) { return AppConfig.serverUrl(context) + PATH; }

    static final Sender HTTP = (url, token, json) -> {
        HttpURLConnection connection = (HttpURLConnection) new URL(url).openConnection();
        try {
            connection.setRequestMethod("POST");
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(8_000);
            connection.setReadTimeout(8_000);
            connection.setRequestProperty("authorization", "Bearer " + token);
            connection.setRequestProperty("content-type", "application/json");
            connection.setDoOutput(true);
            try (OutputStream out = connection.getOutputStream()) { out.write(json.getBytes(StandardCharsets.UTF_8)); }
            return connection.getResponseCode();
        } finally {
            connection.disconnect();
        }
    };
}
