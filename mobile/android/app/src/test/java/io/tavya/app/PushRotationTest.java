package io.tavya.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;

/** A rotated FCM token, sent for every account here (wiki features/apps-multi-account § Push). */
public class PushRotationTest {

    private final Map<String, String> last = new HashMap<>();
    private final List<String> sent = new ArrayList<>();

    private final PushRotation.Sent memory = new PushRotation.Sent() {
        @Override public String last(String slot) { return last.get(slot); }
        @Override public void record(String slot, String token) { last.put(slot, token); }
    };

    /** Answers per slot: null = 200, a number = that status, "offline", "signed-out". */
    private PushRotation.Sender answering(Map<String, Object> answers) {
        return (slot, token) -> {
            sent.add(slot + "=" + token);
            Object answer = answers.get(slot);
            if (answer == null) return;
            if ("offline".equals(answer)) throw new IOException("offline");
            if ("signed-out".equals(answer)) throw new TavyaServer.SignedOut("Signed out");
            throw new TavyaServer.Refused((Integer) answer, "HTTP " + answer);
        };
    }

    @Test
    public void sendsTheNewTokenForEverySignedInAccountAsThatAccount() {
        assertTrue(PushRotation.run("T2", Arrays.asList("default", "slotA"), memory, answering(new HashMap<>())));
        assertEquals(Arrays.asList("default=T2", "slotA=T2"), sent);
        assertEquals("T2", last.get("default"));
        assertEquals("T2", last.get("slotA"));
    }

    @Test
    public void aTokenAlreadySentIsNotSentAgain() {
        last.put("default", "T2");
        assertTrue(PushRotation.run("T2", Arrays.asList("default", "slotA"), memory, answering(new HashMap<>())));
        assertEquals(Arrays.asList("slotA=T2"), sent);
    }

    @Test
    public void pushNotOnForAnAccountCountsAsDoneAndASignedOutOneIsSkipped() {
        Map<String, Object> answers = new HashMap<>();
        answers.put("slotA", 404);
        answers.put("slotB", "signed-out");
        answers.put("slotC", 409);
        assertTrue(PushRotation.run("T2", Arrays.asList("slotA", "slotB", "slotC"), memory, answering(answers)));
        assertEquals("T2", last.get("slotA"));
        assertEquals("T2", last.get("slotC"));
        assertFalse(last.containsKey("slotB"));
    }

    @Test
    public void offlineOrTavyaFailingIsRetriedAndNotRecorded() {
        Map<String, Object> answers = new HashMap<>();
        answers.put("slotA", "offline");
        answers.put("slotB", 503);
        assertFalse(PushRotation.run("T2", Arrays.asList("default", "slotA", "slotB"), memory, answering(answers)));
        assertEquals("T2", last.get("default"));
        assertFalse(last.containsKey("slotA"));
        assertFalse(last.containsKey("slotB"));
        // The retry sends only what is left.
        sent.clear();
        assertTrue(PushRotation.run("T2", Arrays.asList("default", "slotA", "slotB"), memory, answering(new HashMap<>())));
        assertEquals(Arrays.asList("slotA=T2", "slotB=T2"), sent);
    }
}
