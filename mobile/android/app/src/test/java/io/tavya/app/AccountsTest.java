package io.tavya.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertThrows;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import androidx.test.core.app.ApplicationProvider;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/**
 * Several accounts on the phone (wiki features/apps-multi-account): the same
 * cases as the desktop app's (desktop/test/accounts.test.cjs) — migration from
 * one account, Add account, the same person twice, sign-out of one, removal.
 */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class AccountsTest {

    private int n = 0;
    private String stored;

    private Accounts accounts() {
        return new Accounts(new Accounts.Storage() {
            @Override public String read() { return stored; }
            @Override public void write(String json) { stored = json; }
        }, () -> String.format("slot%06d", ++n));
    }

    private static Accounts.Here ada(Accounts a, String slot) { return a.here(slot, "u_ada", "Ada Lovelace", "ada@acme.test", null); }
    private static Accounts.Here nisada(Accounts a, String slot) { return a.here(slot, "u_nisada", "Niṣāda", "nisada@studio.test", null); }

    private static JSONObject row(JSONObject list, String id) throws Exception {
        JSONArray rows = list.getJSONArray("accounts");
        for (int i = 0; i < rows.length(); i++) if (rows.getJSONObject(i).getString("id").equals(id)) return rows.getJSONObject(i);
        return null;
    }

    @Test
    public void anUpdateLearnsItsOneAccountInTheDefaultSlotWithNothingMoved() throws Exception {
        Accounts a = accounts();
        assertEquals(Collections.singletonList(Accounts.DEFAULT), a.slots());
        assertEquals(Accounts.DEFAULT, a.shown());
        Accounts.Here here = ada(a, Accounts.DEFAULT);
        assertNull(here.use);
        assertTrue(here.drop.isEmpty());
        assertEquals("u_ada", a.active());
        JSONObject list = a.list(Accounts.DEFAULT, true, Profiles.ADD_HINT);
        assertEquals("u_ada", list.getString("here"));
        assertFalse(list.getBoolean("adding"));
        assertTrue(list.getBoolean("canAdd"));
        assertFalse(list.has("addHint"));
        assertEquals(0, row(list, "u_ada").getInt("forMe"));
        assertEquals("ada@acme.test", row(list, "u_ada").getString("email"));
        // The one-account app's token entry is the default slot's: nothing to move, an older app still finds it.
        assertEquals("token", DeviceToken.entry(Accounts.DEFAULT));
        assertEquals("token:slot000001", DeviceToken.entry("slot000001"));
        // Kept across starts, with no secret in it.
        assertEquals(Accounts.DEFAULT, accounts().slotOf("u_ada"));
        assertFalse(stored.contains("tvr_"));
    }

    @Test
    public void addAccountOpensANewSlotAndTheSamePersonAgainGoesBackToTheirs() throws Exception {
        Accounts a = accounts();
        ada(a, Accounts.DEFAULT);
        String slot = a.add();
        assertNotEquals(Accounts.DEFAULT, slot);
        assertEquals("one slot being added at a time", slot, a.add());
        assertEquals(slot, a.shown());
        assertEquals(Arrays.asList(Accounts.DEFAULT, slot), a.slots());
        assertTrue(a.list(slot, true, null).getBoolean("adding"));
        assertFalse(a.list(Accounts.DEFAULT, true, null).getBoolean("adding"));
        // Ada signs in there again: back to her slot, the new one is dropped.
        Accounts.Here again = ada(a, slot);
        assertEquals("u_ada", again.use);
        assertEquals(Collections.singletonList(slot), again.drop);
        assertEquals(Collections.singletonList(Accounts.DEFAULT), a.slots());
        // Niṣāda in a new slot: both kept, Niṣāda in front.
        String second = a.add();
        assertTrue(nisada(a, second).drop.isEmpty());
        assertEquals("u_nisada", a.active());
        assertEquals(second, a.shown());
        assertEquals(Arrays.asList("u_ada", "u_nisada"), a.signedIn());
        // Cancel: the slot being added goes.
        String third = a.add();
        assertEquals(third, a.cancelAdd());
        assertEquals(second, a.shown());
    }

    @Test
    public void aSignedOutAccountCountsNothingAndSaysSo() throws Exception {
        Accounts a = accounts();
        ada(a, Accounts.DEFAULT);
        String second = a.add();
        nisada(a, second);
        a.setForMe(Accounts.DEFAULT, 2);
        a.setForMe(second, 3);
        assertEquals(3, row(a.list(Accounts.DEFAULT, true, null), "u_nisada").getInt("forMe"));
        a.signedOut(second);
        JSONObject gone = row(a.list(second, true, null), "u_nisada");
        assertTrue(gone.getBoolean("signedOut"));
        assertEquals(0, gone.getInt("forMe"));
        assertEquals(Collections.singletonList("u_ada"), a.signedIn());
        // Ada's account goes on.
        assertEquals(2, row(a.list(second, true, null), "u_ada").getInt("forMe"));
        // Signed in again there: the mark goes.
        nisada(a, second);
        assertFalse(row(a.list(second, true, null), "u_nisada").has("signedOut"));
    }

    @Test
    public void removingOneAccountLeavesTheOthersAndTheDefaultSlotIsReused() throws Exception {
        Accounts a = accounts();
        ada(a, Accounts.DEFAULT);
        String second = a.add();
        nisada(a, second);
        a.use("u_ada");
        assertEquals(Accounts.DEFAULT, a.remove("u_ada"));
        assertEquals("u_nisada", a.active());
        assertEquals(Collections.singletonList(second), a.slots());
        assertEquals(Accounts.DEFAULT, a.add());
        assertNull(a.remove("u_nobody"));
        Accounts.Invalid refused = assertThrows(Accounts.Invalid.class, () -> a.use("u_nobody"));
        assertEquals("That account isn’t signed in here.", refused.getMessage());
        // Nothing left: the default slot shows Sign in.
        a.cancelAdd();
        a.remove("u_nisada");
        assertEquals(Collections.singletonList(Accounts.DEFAULT), a.slots());
        assertNull(a.active());
    }

    @Test
    public void aSlotWhoseSessionNowSaysSomeoneElseKeepsThem() {
        Accounts a = accounts();
        ada(a, Accounts.DEFAULT);
        String second = a.add();
        nisada(a, second);
        // An older app ran meanwhile, was signed out of Ada and in as Niṣāda in the default slot.
        assertEquals(Collections.singletonList(second), nisada(a, Accounts.DEFAULT).drop);
        assertEquals(Accounts.DEFAULT, a.slotOf("u_nisada"));
        assertNull(a.slotOf("u_ada"));
        assertThrows(Accounts.Invalid.class, () -> a.here(Accounts.DEFAULT, "not an id", "", "", null));
        // An image the page can't show safely is not kept.
        a.here(Accounts.DEFAULT, "u_nisada", "N", "n@x.test", "javascript:alert(1)");
        assertFalse(stored.contains("javascript"));
    }

    @Test
    public void profilesStillInUseAreDeletedLater() {
        Accounts a = accounts();
        a.dropLater("slot000009");
        a.dropLater(Accounts.DEFAULT);
        assertEquals(Collections.singletonList("slot000009"), accounts().toDrop());
        a.dropped("slot000009");
        assertTrue(accounts().toDrop().isEmpty());
    }

    @Test
    public void aDamagedListIsReadAsFarAsItIsValid() {
        stored = "{\"active\":\"u_gone\",\"adding\":\"../x\",\"accounts\":{\"u_ada\":{\"slot\":\"default\",\"name\":\"Ada\"},"
            + "\"bad id\":{\"slot\":\"default\"},\"u_eve\":{\"slot\":\"../../etc\"}},\"drop\":[\"../x\"]}";
        Accounts a = accounts();
        assertEquals(Collections.singletonList("u_ada"), a.signedIn());
        assertEquals("u_ada", a.active());
        assertNull(a.adding());
        assertTrue(a.toDrop().isEmpty());
        stored = "{not json";
        assertEquals(Collections.singletonList(Accounts.DEFAULT), accounts().slots());
    }

    @Test
    public void theAppsListLivesInItsPreferences() {
        Context context = ApplicationProvider.getApplicationContext();
        Accounts a = Accounts.of(context);
        ada(a, Accounts.DEFAULT);
        String json = context.getSharedPreferences("tavya-accounts", Context.MODE_PRIVATE).getString("state", "");
        assertTrue(json.contains("\"u_ada\""));
        List<String> slots = a.slots();
        assertEquals(Accounts.DEFAULT, slots.get(0));
        // Nothing alive yet: the front account is the one the next start shows.
        Accounts.current = null;
        assertEquals(Accounts.DEFAULT, Accounts.front(context));
        a.remove("u_ada");
    }

    @Test
    public void aNotificationForAnAccountNoLongerHereIsNotShown() {
        Accounts a = accounts();
        // Updated from the one-account app, before its page said who it is: everything shows, as before.
        assertTrue(TavyaMessagingService.forAccountHere(a, "u_ada"));
        ada(a, Accounts.DEFAULT);
        String added = a.add();
        nisada(a, added);
        assertTrue(TavyaMessagingService.forAccountHere(a, "u_ada"));
        assertTrue(TavyaMessagingService.forAccountHere(a, "u_nisada"));
        assertTrue(TavyaMessagingService.forAccountHere(a, null));
        a.remove("u_nisada");
        assertFalse(TavyaMessagingService.forAccountHere(a, "u_nisada"));
        assertEquals(Arrays.asList(Accounts.DEFAULT), a.signedInSlots());
        a.signedOut(Accounts.DEFAULT);
        assertFalse(TavyaMessagingService.forAccountHere(a, "u_ada"));
        assertTrue(a.signedInSlots().isEmpty());
    }
}
