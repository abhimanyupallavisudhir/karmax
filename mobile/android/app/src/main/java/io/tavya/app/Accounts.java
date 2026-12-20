package io.tavya.app;

import android.content.Context;
import android.util.Base64;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.CopyOnWriteArrayList;
import java.util.regex.Pattern;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * The tavya accounts this phone holds (wiki features/apps-multi-account), the
 * same decisions as the desktop app's (desktop/src/accounts.cjs). Each account
 * lives in a slot: its own WebView profile (cookies, drafts, caches), its own
 * device token and its own offline files. The list says who is in which slot,
 * never a secret: preferences `tavya-accounts`, entry `state` =
 * {active, adding, accounts: {userId: {slot, name, email, image?, signedOut?}}, drop: [slots]}.
 *
 * Slot `default` is where the one-account app always kept its account (the
 * WebView's default profile, the `token` entry of DeviceToken): an update
 * learns whose it is when its console says (here), so nobody signs in again,
 * and an older app installed over this one opens as that account. Other slots
 * are random ids: WebView profile `tavya-<slot>`, device token `token:<slot>`,
 * files under no-backup/accounts/<slot>/.
 *
 * The phone shows one slot at a time, in one WebView: MainActivity attaches it
 * to the shown slot's profile, and a switch recreates the activity.
 */
final class Accounts {

    static final String DEFAULT = "default";
    static final Pattern SLOT = Pattern.compile("^(default|[A-Za-z0-9_-]{8,32})$");
    private static final Pattern USER = Pattern.compile("^[\\w-]{1,128}$");
    private static final Pattern IMAGE = Pattern.compile("^(https:|data:image/).*", Pattern.DOTALL);
    private static final String PREFS = "tavya-accounts";
    private static final String ENTRY = "state";

    /** Where the list is kept: preferences in the app, a string in tests. */
    interface Storage {
        String read();
        void write(String json);
    }

    /** A refusal the page shows as it is. */
    static final class Invalid extends IllegalArgumentException {
        Invalid(String message) { super(message); }
    }

    static final class Entry {
        String slot;
        String name = "";
        String email = "";
        String image;
        boolean signedOut;
    }

    /** What here() decided: `use` = the same person added again goes back to their slot; `drop` = slots to clear. */
    static final class Here {
        final String use;
        final List<String> drop;
        Here(String use, List<String> drop) { this.use = use; this.drop = drop; }
    }

    private static Accounts shared;
    /** The slot of the WebView alive now (MainActivity.load), or null before there is one. */
    static volatile String current;
    private static final List<Runnable> listeners = new CopyOnWriteArrayList<>();

    static synchronized Accounts of(Context context) {
        if (shared == null) {
            Context app = context.getApplicationContext();
            shared = new Accounts(new Storage() {
                @Override public String read() { return app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).getString(ENTRY, null); }
                // commit(): a switch recreates the activity right after, which reads it.
                @Override public void write(String json) { app.getSharedPreferences(PREFS, Context.MODE_PRIVATE).edit().putString(ENTRY, json).commit(); }
            }, Accounts::randomSlot);
        }
        return shared;
    }

    /** The slot in front: the live WebView's, else the one the next start shows (a push or the widget in the background). */
    static String front(Context context) {
        String slot = current;
        return slot != null ? slot : of(context).shown();
    }

    /** Called (on any thread) after the list changed: the plugin tells the page. */
    static void listen(Runnable listener) { listeners.add(listener); }
    static void unlisten(Runnable listener) { listeners.remove(listener); }
    static void changed() { for (Runnable listener : listeners) listener.run(); }

    private final Storage storage;
    private final java.util.function.Supplier<String> random;
    private final Map<String, Integer> forMe = new HashMap<>();
    private String active;
    private String adding;
    private final LinkedHashMap<String, Entry> accounts = new LinkedHashMap<>();
    private final LinkedHashSet<String> drop = new LinkedHashSet<>();

    Accounts(Storage storage, java.util.function.Supplier<String> random) {
        this.storage = storage;
        this.random = random;
        read();
    }

    private static String randomSlot() {
        byte[] bytes = new byte[9];
        new SecureRandom().nextBytes(bytes);
        return Base64.encodeToString(bytes, Base64.URL_SAFE | Base64.NO_WRAP | Base64.NO_PADDING);
    }

    private void read() {
        JSONObject raw;
        try {
            String text = storage.read();
            raw = text == null ? new JSONObject() : new JSONObject(text);
        } catch (JSONException e) {
            raw = new JSONObject();
        }
        JSONObject list = raw.optJSONObject("accounts");
        for (Iterator<String> ids = list == null ? null : list.keys(); ids != null && ids.hasNext(); ) {
            String id = ids.next();
            JSONObject entry = list.optJSONObject(id);
            if (entry == null || !USER.matcher(id).matches() || !SLOT.matcher(entry.optString("slot")).matches()) continue;
            Entry e = new Entry();
            e.slot = entry.optString("slot");
            e.name = entry.optString("name", "");
            e.email = entry.optString("email", "");
            String image = entry.optString("image", "");
            e.image = image.isEmpty() ? null : image;
            e.signedOut = entry.optBoolean("signedOut", false);
            accounts.put(id, e);
        }
        String rawActive = raw.optString("active", "");
        active = accounts.containsKey(rawActive) ? rawActive : accounts.isEmpty() ? null : accounts.keySet().iterator().next();
        String rawAdding = raw.optString("adding", "");
        adding = SLOT.matcher(rawAdding).matches() && slotHolder(rawAdding) == null ? rawAdding : null;
        JSONArray pending = raw.optJSONArray("drop");
        for (int i = 0; pending != null && i < pending.length(); i++) {
            String slot = pending.optString(i);
            if (SLOT.matcher(slot).matches() && !DEFAULT.equals(slot)) drop.add(slot);
        }
    }

    private void save() {
        try {
            JSONObject list = new JSONObject();
            for (Map.Entry<String, Entry> account : accounts.entrySet()) {
                Entry e = account.getValue();
                JSONObject entry = new JSONObject().put("slot", e.slot).put("name", e.name).put("email", e.email);
                if (e.image != null) entry.put("image", e.image);
                if (e.signedOut) entry.put("signedOut", true);
                list.put(account.getKey(), entry);
            }
            JSONObject state = new JSONObject()
                .put("active", active == null ? JSONObject.NULL : active)
                .put("adding", adding == null ? JSONObject.NULL : adding)
                .put("accounts", list);
            if (!drop.isEmpty()) state.put("drop", new JSONArray(drop));
            storage.write(state.toString());
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    private String slotHolder(String slot) {
        for (Map.Entry<String, Entry> account : accounts.entrySet()) if (account.getValue().slot.equals(slot)) return account.getKey();
        return null;
    }

    synchronized String active() { return active; }
    synchronized String adding() { return adding; }
    synchronized String accountOf(String slot) { return slotHolder(slot); }
    synchronized String slotOf(String id) { Entry e = id == null ? null : accounts.get(id); return e == null ? null : e.slot; }

    synchronized List<String> signedIn() {
        List<String> out = new ArrayList<>();
        for (Map.Entry<String, Entry> account : accounts.entrySet()) if (!account.getValue().signedOut) out.add(account.getKey());
        return out;
    }

    /** Whether no account is listed yet (an app updated from the one-account one, before its page said who it is). */
    synchronized boolean isEmpty() { return accounts.isEmpty(); }

    /** The slots of the accounts signed in here. */
    synchronized List<String> signedInSlots() {
        List<String> out = new ArrayList<>();
        for (Entry e : accounts.values()) if (!e.signedOut) out.add(e.slot);
        return out;
    }

    /** Every slot with something in it: every account's, the one being added; the default one when there is nothing else. */
    synchronized List<String> slots() {
        LinkedHashSet<String> slots = new LinkedHashSet<>();
        for (Entry e : accounts.values()) slots.add(e.slot);
        if (adding != null) slots.add(adding);
        if (slots.isEmpty()) slots.add(DEFAULT);
        return new ArrayList<>(slots);
    }

    /** The slot in front: the one being added, else the active account's. */
    synchronized String shown() {
        if (adding != null) return adding;
        String slot = slotOf(active);
        return slot != null ? slot : slots().get(0);
    }

    /** What TavyaAccounts.list() answers to the page in `slot`. */
    synchronized JSONObject list(String slot, boolean canAdd, String addHint) {
        try {
            JSONArray rows = new JSONArray();
            for (Map.Entry<String, Entry> account : accounts.entrySet()) {
                Entry e = account.getValue();
                JSONObject row = new JSONObject().put("id", account.getKey()).put("name", e.name).put("email", e.email);
                if (e.image != null) row.put("image", e.image);
                if (e.signedOut) row.put("signedOut", true);
                Integer count = forMe.get(e.slot);
                row.put("forMe", e.signedOut || count == null ? 0 : count);
                rows.put(row);
            }
            String here = slotHolder(slot);
            JSONObject out = new JSONObject()
                .put("here", here == null ? JSONObject.NULL : here)
                .put("active", active == null ? JSONObject.NULL : active)
                .put("adding", adding != null && adding.equals(slot))
                .put("accounts", rows)
                .put("canAdd", canAdd);
            if (!canAdd && addHint != null) out.put("addHint", addHint);
            return out;
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        }
    }

    /** The For-me count a slot's console last reported (TavyaPhone.setContext). */
    synchronized void setForMe(String slot, int count) { forMe.put(slot, Math.max(0, count)); }

    /** Add account: a new slot showing the sign-in (the default one when no account holds it: what an older app opens). */
    synchronized String add() {
        if (adding == null) {
            Set<String> taken = new LinkedHashSet<>();
            for (Entry e : accounts.values()) taken.add(e.slot);
            String slot = taken.contains(DEFAULT) ? random.get() : DEFAULT;
            while (taken.contains(slot) || drop.contains(slot) || !SLOT.matcher(slot).matches()) slot = random.get();
            adding = slot;
            save();
        }
        return adding;
    }

    /** Cancel adding: the slot to drop (nothing was signed in there), or null. */
    synchronized String cancelAdd() {
        String slot = adding;
        adding = null;
        save();
        return slot;
    }

    /**
     * The page in `slot` says who it is signed in as (`id` and the rest), or that it is signed out (`id` null).
     * The same person added again goes back to their slot (the new one is dropped); a slot whose page now says
     * someone another slot also holds keeps them (the other is dropped).
     */
    synchronized Here here(String slot, String id, String name, String email, String image) {
        List<String> dropped = new ArrayList<>();
        if (slot == null || !SLOT.matcher(slot).matches()) return new Here(null, dropped);
        if (id == null || id.isEmpty()) {
            String holder = slotHolder(slot);
            if (holder != null && !accounts.get(holder).signedOut) { accounts.get(holder).signedOut = true; save(); }
            return new Here(null, dropped);
        }
        if (!USER.matcher(id).matches()) throw new Invalid("Not an account.");
        String elsewhere = slotOf(id);
        if (elsewhere != null && !elsewhere.equals(slot)) {
            if (slot.equals(adding)) {
                adding = null;
                active = id;
                save();
                dropped.add(slot);
                return new Here(id, dropped);
            }
            dropped.add(elsewhere);
        }
        // Whoever this slot held before is not here any more.
        for (Iterator<Map.Entry<String, Entry>> it = accounts.entrySet().iterator(); it.hasNext(); ) {
            Map.Entry<String, Entry> account = it.next();
            if (account.getValue().slot.equals(slot) && !account.getKey().equals(id)) it.remove();
        }
        Entry e = new Entry();
        e.slot = slot;
        e.name = clip(name, 200);
        e.email = clip(email, 320);
        e.image = image != null && IMAGE.matcher(image).matches() && image.length() < 200_000 ? image : null;
        accounts.put(id, e);
        if (slot.equals(adding)) { adding = null; active = id; }
        if (active == null || !accounts.containsKey(active)) active = id;
        save();
        return new Here(null, dropped);
    }

    /** Mark a slot's sign-in as ended (its device token was refused). */
    synchronized void signedOut(String slot) { here(slot, null, null, null, null); }

    /** Show an account. */
    synchronized void use(String id) {
        if (id == null || !accounts.containsKey(id)) throw new Invalid("That account isn’t signed in here.");
        active = id;
        adding = null; // its slot is dropped by the caller (cancelAdd first)
        save();
    }

    /** Forget an account here; the slot to drop. The next account signed in is shown. */
    synchronized String remove(String id) {
        Entry e = id == null ? null : accounts.remove(id);
        if (e == null) return null;
        forMe.remove(e.slot);
        if (id.equals(active)) {
            List<String> signedIn = signedIn();
            active = !signedIn.isEmpty() ? signedIn.get(0) : accounts.isEmpty() ? null : accounts.keySet().iterator().next();
        }
        save();
        return e.slot;
    }

    /** Profiles to delete once no WebView uses them (a profile in use can't be). */
    synchronized void dropLater(String slot) {
        if (DEFAULT.equals(slot) || slot == null) return;
        drop.add(slot);
        save();
    }

    synchronized List<String> toDrop() { return new ArrayList<>(drop); }

    synchronized void dropped(String slot) {
        if (drop.remove(slot)) save();
    }

    private static String clip(String text, int max) {
        String s = text == null ? "" : text;
        return s.length() > max ? s.substring(0, max) : s;
    }
}
