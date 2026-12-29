package io.tavya.app;

import android.app.Activity;
import android.content.Intent;
import android.net.Uri;
import android.os.Bundle;
import android.webkit.WebView;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {

    /** A switch of account: what the next WebView opens (a page, or nothing), kept across recreate(). */
    private static volatile Intent switchTo;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        Intent switched = switchTo;
        switchTo = null;
        // Share, the assistant gesture: handed to the console as links (EntryPoints).
        // After a switch of account, only the page it asked for: the link this activity started with was the other account's.
        setIntent(switched != null ? switched : EntryPoints.translate(this, getIntent(), savedInstanceState == null));
        // Local plugins must be registered before the bridge is created in super.onCreate.
        registerPlugin(TavyaSignInPlugin.class);
        registerPlugin(TavyaPhonePlugin.class);
        registerPlugin(TavyaOfflineFilesPlugin.class);
        registerPlugin(TavyaCameraBackupPlugin.class);
        registerPlugin(TavyaAccountsPlugin.class);
        registerPlugin(TavyaSmsPlugin.class);
        // An instance registers after the plugin classes from capacitor.plugins.json,
        // so this replaces the stock PushNotifications plugin (same JS name).
        bridgeBuilder.addPluginInstance(new TavyaPushNotificationsPlugin());
        super.onCreate(savedInstanceState);
        if (savedInstanceState == null && switched == null) catchUp();
    }

    /**
     * At start (wiki features/apps-multi-account): removed accounts' sign-ins tavya has not heard end yet, and the
     * phone's current FCM token for every account here (a rotation missed while the app was not running, or offline).
     */
    private void catchUp() {
        android.content.Context app = getApplicationContext();
        if (PendingRevocations.of(app).size() > 0) RevocationWorker.enqueue(app);
        if (!TavyaPushNotificationsPlugin.firebaseConfigured(app)) return;
        try {
            com.google.firebase.messaging.FirebaseMessaging.getInstance().getToken()
                .addOnSuccessListener((token) -> PushTokenWorker.enqueue(app, token));
        } catch (IllegalStateException notConfigured) {
            // No Firebase app in this build.
        }
    }

    /**
     * Before the bridge loads the console: the WebView takes the shown account's
     * storage (wiki features/apps-multi-account), and profiles of accounts removed
     * while their WebView was alive are deleted now that none is.
     */
    @Override
    protected void load() {
        Accounts accounts = Accounts.of(this);
        String slot = Profiles.supported() ? accounts.shown() : Accounts.DEFAULT;
        Accounts.current = slot;
        for (String gone : accounts.toDrop()) if (!gone.equals(slot) && Profiles.clear(gone)) accounts.dropped(gone);
        WebView webView = findViewById(com.getcapacitor.android.R.id.webview);
        Profiles.attach(webView, slot);
        super.load();
    }

    @Override
    protected void onNewIntent(Intent intent) {
        Intent link = EntryPoints.translate(this, intent, true);
        setIntent(link);
        super.onNewIntent(link);
    }

    /** Show the account Accounts says is in front now, opening `path` (a console page) when given. */
    static void showShown(Activity activity, String path) {
        Intent next = path != null
            ? new Intent(Intent.ACTION_VIEW, Uri.parse("io.tavya.app://open").buildUpon().appendQueryParameter("path", path).build(), activity, MainActivity.class)
            : new Intent(Intent.ACTION_MAIN, null, activity, MainActivity.class);
        switchTo = next;
        activity.setIntent(next);
        activity.recreate();
    }
}
