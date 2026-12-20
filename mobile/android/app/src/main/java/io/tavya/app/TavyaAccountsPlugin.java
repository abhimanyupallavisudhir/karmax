package io.tavya.app;

import android.app.Activity;
import android.content.Context;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.IOException;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * TavyaAccounts (wiki features/apps-multi-account): several tavya accounts on
 * one phone, the same interface as the desktop app's, so the console draws one
 * switcher (web/app.js, its profile menu):
 *
 *   list() → {here, active, adding, accounts: [{id, name, email, image?, forMe?, signedOut?}], canAdd, addHint?}
 *   use({id, path?}) · add() · cancelAdd() · remove({id})
 *   here({id, name, email, image?}) → {use?}: the page is signed in as that account;
 *     here({}): it is signed out (its account is marked so: "Sign in again")
 *   route({path, as?}) → {id} | {choose: [ids]} | {none: true}: which account a link opens in (LinkRoute)
 *   event 'accounts': the list changed
 *
 * The phone keeps one WebView. Showing another account recreates the activity,
 * whose new WebView takes that account's profile (MainActivity.load).
 */
@CapacitorPlugin(name = "TavyaAccounts")
public class TavyaAccountsPlugin extends Plugin {

    private final ExecutorService work = Executors.newCachedThreadPool();
    private Runnable listener;
    /** The account slot of this page (the WebView's profile). */
    private String slot = Accounts.DEFAULT;

    @Override
    public void load() {
        slot = Accounts.front(getContext());
        listener = () -> notifyListeners("accounts", state());
        Accounts.listen(listener);
    }

    @Override
    protected void handleOnDestroy() {
        if (listener != null) Accounts.unlisten(listener);
        work.shutdown();
    }

    private Accounts accounts() { return Accounts.of(getContext()); }

    private JSObject state() {
        JSONObject list = accounts().list(slot, Profiles.supported(), Profiles.ADD_HINT);
        try { return JSObject.fromJSONObject(list); } catch (JSONException e) { return new JSObject(); }
    }

    @PluginMethod
    public void list(PluginCall call) { call.resolve(state()); }

    @PluginMethod
    public void here(PluginCall call) {
        Accounts.Here here;
        try {
            here = accounts().here(slot, call.getString("id"), call.getString("name"), call.getString("email"), call.getString("image"));
        } catch (Accounts.Invalid e) {
            call.reject(e.getMessage(), "invalid");
            return;
        }
        JSObject answer = new JSObject();
        if (here.use != null) answer.put("use", here.use);
        call.resolve(answer);
        Accounts.changed();
        onMain(() -> {
            for (String gone : here.drop) dropSlot(gone);
            // The same person signed in again: back to their own slot (this one was the new one, dropped).
            if (here.use != null) show(null);
        });
    }

    @PluginMethod
    public void use(PluginCall call) {
        String id = call.getString("id");
        String path = call.getString("path");
        if (path != null && (!path.startsWith("/") || path.startsWith("//") || path.startsWith("/\\"))) {
            call.reject("Not a console page.", "invalid");
            return;
        }
        String target = accounts().slotOf(id);
        if (target == null) { call.reject("That account isn’t signed in here.", "invalid"); return; }
        if (!Accounts.DEFAULT.equals(target) && !Profiles.supported()) { call.reject(Profiles.ADD_HINT, "unavailable"); return; }
        String adding = accounts().adding();
        if (adding != null) accounts().cancelAdd();
        accounts().use(id);
        call.resolve();
        Accounts.changed();
        onMain(() -> {
            if (adding != null && !adding.equals(target)) dropSlot(adding);
            if (!target.equals(slot)) show(path);
        });
    }

    @PluginMethod
    public void add(PluginCall call) {
        if (!Profiles.supported()) { call.reject(Profiles.ADD_HINT, "unavailable"); return; }
        String adding = accounts().add();
        call.resolve();
        Accounts.changed();
        if (!adding.equals(slot)) onMain(() -> show(null));
    }

    @PluginMethod
    public void cancelAdd(PluginCall call) {
        String adding = accounts().cancelAdd();
        call.resolve();
        Accounts.changed();
        if (adding == null) return;
        String shown = accounts().shown();
        onMain(() -> {
            if (!adding.equals(shown)) dropSlot(adding);
            if (!shown.equals(slot)) show(null);
        });
    }

    @PluginMethod
    public void remove(PluginCall call) {
        String id = call.getString("id");
        String gone = accounts().slotOf(id);
        if (gone == null) { call.resolve(); return; }
        accounts().remove(id);
        call.resolve();
        Accounts.changed();
        onMain(() -> {
            dropSlot(gone);
            // This page's account: the next one signed in is shown (or the sign-in, on clean storage).
            if (gone.equals(slot)) show(null);
        });
    }

    @PluginMethod
    public void route(PluginCall call) {
        String path = call.getString("path");
        if (path == null || !path.startsWith("/") || path.startsWith("//")) { call.reject("Not a console page.", "invalid"); return; }
        String as = call.getString("as");
        Context context = getContext().getApplicationContext();
        work.execute(() -> {
            Accounts accounts = Accounts.of(context);
            List<String> signedIn = accounts.signedIn();
            JSONObject where = LinkRoute.route(path, as, accounts.accountOf(slot), signedIn, (account, link) -> {
                String at = accounts.slotOf(account);
                if (at == null) return null;
                try {
                    return TavyaServer.forSlot(context, at).get("/api/user/link-access?path=" + URLEncoder.encode(link, "UTF-8"));
                } catch (TavyaServer.Refused e) {
                    if (e.status == 401 || e.status == 403 || e.status == 404) return null;
                    throw e;
                }
                // TavyaServer.SignedOut (no device token for it here): unknown, as offline.
            });
            try { call.resolve(JSObject.fromJSONObject(where)); }
            catch (JSONException e) { call.resolve(new JSObject()); }
        });
    }

    private void onMain(Runnable step) { getBridge().executeOnMainThread(step); }

    /** Recreate the activity on the account in front now (its WebView, its storage), opening `path` when given. */
    private void show(String path) {
        Activity activity = getActivity();
        if (activity == null || activity.isFinishing()) return;
        PhoneState.switched(getContext());
        MainActivity.showShown(activity, path);
    }

    /**
     * Forget a slot here (UI thread: WebView profiles): its sign-in on tavya (the
     * session and the device token, best effort, in the background), its device
     * token, offline files and browser storage, and the camera backup if it was its.
     * Its offline edits not yet sent stay on the phone, as when signing out.
     */
    private void dropSlot(String gone) {
        Context app = getContext().getApplicationContext();
        String origin = AppConfig.serverUrl(app);
        // Read before it is forgotten here: what it takes to end the session on tavya too.
        String session = Profiles.cookieHeader(gone, origin);
        // The default storage's HTTP cache can only be emptied through a WebView of it: this page's, if it is that one.
        if (Accounts.DEFAULT.equals(gone) && gone.equals(slot) && getBridge().getWebView() != null) getBridge().getWebView().clearCache(true);
        if (!Profiles.clear(gone)) accounts().dropLater(gone);
        // Off the main thread: the token waits for a refresh of it in flight (its lock).
        work.execute(() -> {
            String refresh;
            TavyaServer server = TavyaServer.forSlot(app, gone);
            synchronized (server) {
                refresh = DeviceToken.read(app, gone);
                DeviceToken.clear(app, gone);
            }
            TavyaServer.drop(gone);
            deleteTree(new File(TavyaOfflineFilesPlugin.slotDir(app, gone), "offline-files"));
            deleteTree(new File(app.getCacheDir(), Accounts.DEFAULT.equals(gone) ? "offline-open" : "offline-open-" + gone));
            if (CameraBackup.ownerSlot(app).equals(gone)) CameraBackup.reset(app);
            signOutOnServer(origin, session, refresh);
        });
    }

    private static void signOutOnServer(String origin, String session, String refresh) {
        if (session != null && !session.isEmpty()) {
            post(origin + "/api/logout", "application/json", "{}", session, origin);
        }
        if (refresh != null) {
            try {
                post(origin + "/oauth/revoke", "application/x-www-form-urlencoded",
                    "token=" + URLEncoder.encode(refresh, "UTF-8") + "&token_type_hint=refresh_token", null, null);
            } catch (IOException ignored) { /* UTF-8 is always there */ }
        }
    }

    private static void post(String url, String type, String body, String cookie, String origin) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setRequestMethod("POST");
            connection.setInstanceFollowRedirects(false);
            connection.setConnectTimeout(10_000);
            connection.setReadTimeout(10_000);
            connection.setRequestProperty("content-type", type);
            if (cookie != null) connection.setRequestProperty("Cookie", cookie);
            if (origin != null) connection.setRequestProperty("origin", origin);
            connection.setDoOutput(true);
            try (OutputStream out = connection.getOutputStream()) { out.write(body.getBytes(StandardCharsets.UTF_8)); }
            connection.getResponseCode();
        } catch (IOException ignored) {
            // Offline: the session ends with its age, the token with its grant's.
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private static void deleteTree(File file) {
        File[] children = file.listFiles();
        if (children != null) for (File child : children) deleteTree(child);
        file.delete();
    }
}
