package io.tavya.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** An account removed while offline still has its sign-in ended on tavya (wiki features/apps-multi-account § Remove). */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class PendingRevocationsTest {

    private String stored;
    private final List<String> calls = new ArrayList<>();
    private int status = 200;
    private boolean offline = false;

    private PendingRevocations pending() {
        return new PendingRevocations(new PendingRevocations.Storage() {
            @Override public String read() { return stored; }
            @Override public void write(String json) { stored = json; }
        });
    }

    private final PendingRevocations.Sender sender = (path, type, body, cookie) -> {
        calls.add(path + " " + (cookie != null ? cookie : body));
        if (offline) throw new IOException("offline");
        return status;
    };

    @Test
    public void offlineKeepsItAcrossARestartAndOnlineEndsIt() {
        PendingRevocations list = pending();
        list.add("tvr_grant_1.x", "better-auth.session_token=s1");
        offline = true;
        assertFalse(list.flush(sender));
        assertEquals(1, list.size());
        // The app restarts: the list is still there.
        PendingRevocations again = pending();
        assertEquals(1, again.size());
        offline = false;
        calls.clear();
        assertTrue(again.flush(sender));
        assertEquals(0, again.size());
        // The device token is revoked (that ends the session too); the cookie was never kept beside it.
        assertEquals(1, calls.size());
        assertTrue(calls.get(0).startsWith("/oauth/revoke token=tvr_grant_1.x&"));
        assertEquals(0, pending().size());
    }

    @Test
    public void tavyaFailingKeepsItAndAnyAnswerBelow500EndsIt() {
        PendingRevocations list = pending();
        list.add("tvr_grant_1.x", null);
        status = 503;
        assertFalse(list.flush(sender));
        assertEquals(1, list.size());
        status = 400;
        assertTrue(list.flush(sender));
        assertEquals(0, list.size());
    }

    @Test
    public void withoutADeviceTokenItSignsTheSessionOut() {
        PendingRevocations list = pending();
        list.add(null, "better-auth.session_token=s2");
        list.add(null, null);
        assertEquals(1, list.size());
        status = 401;
        assertTrue(list.flush(sender));
        assertEquals(1, calls.size());
        assertEquals("/api/logout better-auth.session_token=s2", calls.get(0));
    }
}
