package io.tavya.app;

import java.io.IOException;
import java.util.List;

/**
 * The phone's FCM token rotated (wiki features/apps-multi-account § Push): it is
 * one token for every account here, but only the page on screen registers it.
 * So the app moves each signed-in account's push row to it, as that account
 * (its own device token): POST /api/user/push-subscriptions {rotated: true}.
 *
 * The decisions, without Android: who is sent to, what counts as done, what is
 * retried. PushTokenWorker runs it.
 */
final class PushRotation {

    /** Sends the new token as the account in `slot`; throws TavyaServer.SignedOut, Refused or another IOException. */
    interface Sender {
        void send(String slot, String token) throws IOException;
    }

    /** The token last sent per slot, so a token already sent is not sent again. */
    interface Sent {
        String last(String slot);
        void record(String slot, String token);
    }

    private PushRotation() {}

    /**
     * Send `token` for each of `slots` (the signed-in accounts'). Done for a slot when tavya answered (200: its row
     * moved; 404: push isn't on for it here; another 4xx: nothing to retry). A signed-out slot is skipped. True when
     * nothing is left to retry (offline, or tavya failing: false, and those slots are not recorded).
     */
    static boolean run(String token, List<String> slots, Sent sent, Sender sender) {
        boolean done = true;
        for (String slot : slots) {
            if (token.equals(sent.last(slot))) continue;
            try {
                sender.send(slot, token);
            } catch (TavyaServer.SignedOut e) {
                // Its sign-in here ended: its row goes with it (the server drops it at the next send).
                continue;
            } catch (TavyaServer.Refused e) {
                if (e.status >= 500) { done = false; continue; }
                if (e.status == 401 || e.status == 403) continue;
            } catch (IOException e) {
                done = false;
                continue;
            }
            sent.record(slot, token);
        }
        return done;
    }
}
