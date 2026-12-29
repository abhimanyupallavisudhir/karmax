package io.tavya.app;

import androidx.annotation.NonNull;
import com.capacitorjs.plugins.pushnotifications.MessagingService;
import com.google.firebase.messaging.RemoteMessage;

/**
 * Capacitor's FCM service, plus the server's data-only refresh (sent to Android
 * phones beside each alert, src/collaboration/native-push.ts fcmRefreshBody):
 * a notification message never runs app code in the background, a data
 * message does, so the widget's count follows push arrival.
 *
 * With several accounts (wiki features/apps-multi-account § Push): a new token
 * goes to every account signed in here (PushTokenWorker), not only to the one
 * on screen; and a message for an account no longer signed in here is not shown
 * (where app code runs: in front; behind, Android shows a notification message
 * itself, until tavya has heard the sign-in end, PendingRevocations).
 */
public class TavyaMessagingService extends MessagingService {

    @Override
    public void onNewToken(@NonNull String token) {
        // The page on screen hears it too ("registration"), and registers it for its own account.
        super.onNewToken(token);
        PushTokenWorker.enqueue(this, token);
    }

    @Override
    public void onMessageReceived(@NonNull RemoteMessage message) {
        if ("refresh".equals(message.getData().get("type"))) {
            // FCM's own background thread, with seconds to spare.
            PhoneState.refreshNow(this);
            return;
        }
        if (!forAccountHere(Accounts.of(this), message.getData().get("user"))) return;
        // An ask with its answers as buttons (#1852): drawn here, since a notification message carries none.
        if (AskNotification.isAsk(message.getData())) {
            AskNotification.show(this, message.getMessageId(), message.getData());
            return;
        }
        super.onMessageReceived(message);
    }

    /** Whether a message naming `user` is for an account signed in here (one naming nobody, or an app not yet listing anyone: yes). */
    static boolean forAccountHere(Accounts accounts, String user) {
        if (user == null || user.isEmpty() || accounts.isEmpty()) return true;
        return accounts.signedIn().contains(user);
    }
}
