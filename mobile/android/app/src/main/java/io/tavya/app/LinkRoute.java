package io.tavya.app;

import java.io.IOException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutionException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * Which account a link opens in (wiki features/apps-multi-account § Deep/share
 * links), read first as the CLI and the desktop app do (desktop/src/link-route.cjs):
 * the account the link names (`as`, a push's person) → the account asking, if
 * it can see it (or the person its task acts for, if signed in here and able
 * to see it) → the others, each asked once. One that can see it: open there;
 * several: the page asks "Open as"; none: the page says so. Every question is
 * a read (GET /api/user/link-access) with that account's own sign-in; nothing
 * is ever written as another account.
 */
final class LinkRoute {

    /** What an account can see: the answer (it can), null (it can't); throws when it couldn't ask (offline). */
    interface Checker {
        JSONObject check(String account, String path) throws IOException;
    }

    private LinkRoute() {}

    /** {id} | {choose: [ids]} | {none: true}. */
    static JSONObject route(String path, String as, String current, List<String> accounts, Checker checker) {
        ExecutorService pool = Executors.newFixedThreadPool(Math.max(1, Math.min(4, accounts.size())));
        Map<String, Future<JSONObject>> asked = new HashMap<>();
        try {
            Asker ask = id -> asked.computeIfAbsent(id, key -> pool.submit(() -> checker.check(key, path)));
            Set<String> here = new LinkedHashSet<>(accounts);
            if (as != null && here.contains(as) && sees(ask.ask(as))) return id(as);
            if (current != null && here.contains(current)) {
                JSONObject mine = answer(ask.ask(current));
                if (mine != null) {
                    String actsFor = mine.optString("actsFor", "");
                    // A task acting for another account here opens as that account, where it is that person's own.
                    if (!actsFor.isEmpty() && !actsFor.equals(current) && here.contains(actsFor) && sees(ask.ask(actsFor))) return id(actsFor);
                    return id(current);
                }
            }
            List<String> others = new ArrayList<>();
            for (String id : accounts) if (!id.equals(current)) { others.add(id); ask.ask(id); }
            List<String> seeing = new ArrayList<>();
            String actsFor = null;
            for (String id : others) {
                JSONObject answer = answer(ask.ask(id));
                if (answer == null) continue;
                seeing.add(id);
            }
            for (String id : others) {
                JSONObject answer = answer(ask.ask(id));
                String who = answer == null ? "" : answer.optString("actsFor", "");
                if (!who.isEmpty() && seeing.contains(who)) { actsFor = who; break; }
            }
            if (actsFor != null) return id(actsFor);
            if (seeing.size() == 1) return id(seeing.get(0));
            if (seeing.size() > 1) return new JSONObject().put("choose", new JSONArray(seeing));
            // An account that could not be asked (offline) might see it: open where the person is; the page says what it can.
            boolean unknown = false;
            for (Future<JSONObject> answer : asked.values()) if (failed(answer)) unknown = true;
            if (unknown && current != null) return id(current);
            return new JSONObject().put("none", true);
        } catch (JSONException e) {
            throw new IllegalStateException(e);
        } finally {
            pool.shutdownNow();
        }
    }

    private interface Asker { Future<JSONObject> ask(String id); }

    private static JSONObject id(String id) throws JSONException { return new JSONObject().put("id", id); }

    private static boolean sees(Future<JSONObject> answer) { return answer(answer) != null; }

    private static JSONObject answer(Future<JSONObject> answer) {
        try { return answer.get(); }
        catch (ExecutionException e) { return null; }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); return null; }
    }

    private static boolean failed(Future<JSONObject> answer) {
        try { answer.get(); return false; }
        catch (ExecutionException e) { return true; }
        catch (InterruptedException e) { Thread.currentThread().interrupt(); return true; }
    }
}
