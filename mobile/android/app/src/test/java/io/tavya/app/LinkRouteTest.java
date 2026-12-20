package io.tavya.app;

import static org.junit.Assert.assertEquals;

import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** Which account a link opens in, read first (the desktop app's cases: desktop/test/accounts.test.cjs). */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class LinkRouteTest {

    private final Map<String, List<String>> seen = new HashMap<>();
    private final Map<String, String> acts = new HashMap<>();
    private final List<String> calls = Collections.synchronizedList(new ArrayList<>());

    private final LinkRoute.Checker check = (id, path) -> {
        calls.add(id);
        if (id.equals("u_offline")) throw new IOException("offline");
        List<String> paths = seen.get(id);
        if (paths == null || !paths.contains(path)) return null;
        JSONObject answer = new JSONObject();
        try { if (acts.containsKey(path)) answer.put("actsFor", acts.get(path)); } catch (Exception e) { throw new IOException(e); }
        return answer;
    };

    private String route(String path, String current, String as, String... accounts) {
        calls.clear();
        List<String> here = accounts.length == 0 ? Arrays.asList("u_ada", "u_nisada", "u_grace") : Arrays.asList(accounts);
        return LinkRoute.route(path, as, current, here, check).toString();
    }

    @Test
    public void aLinkOpensInTheAccountThatCanSeeIt() {
        seen.put("u_ada", new ArrayList<>(Arrays.asList("/acme/site/tasks/1", "/shared")));
        seen.put("u_nisada", new ArrayList<>(Arrays.asList("/studio/launch/tasks/12", "/shared")));
        seen.put("u_grace", new ArrayList<>());
        acts.put("/acme/site/tasks/1", "u_nisada");
        // This account sees it: here, asking nobody else.
        assertEquals("{\"id\":\"u_nisada\"}", route("/studio/launch/tasks/12", "u_nisada", null));
        assertEquals(Collections.singletonList("u_nisada"), calls);
        // Another sees it: there.
        assertEquals("{\"id\":\"u_nisada\"}", route("/studio/launch/tasks/12", "u_ada", null));
        // The link names its account (a push for Niṣāda): that one, if it can see it.
        assertEquals("{\"id\":\"u_nisada\"}", route("/shared", "u_ada", "u_nisada"));
        // A task acting for another account here opens as that account (if it can see it).
        assertEquals("{\"id\":\"u_ada\"}", route("/acme/site/tasks/1", "u_ada", null));
        seen.get("u_nisada").add("/acme/site/tasks/1");
        assertEquals("{\"id\":\"u_nisada\"}", route("/acme/site/tasks/1", "u_ada", null));
        // Several others can: the page asks.
        assertEquals("{\"choose\":[\"u_ada\",\"u_nisada\"]}", route("/shared", "u_grace", null));
        // None: said so; each asked once.
        assertEquals("{\"none\":true}", route("/nowhere", "u_ada", null));
        List<String> asked = new ArrayList<>(calls);
        Collections.sort(asked);
        assertEquals(Arrays.asList("u_ada", "u_grace", "u_nisada"), asked);
        // One that couldn't be asked might see it: open where the person is.
        assertEquals("{\"id\":\"u_ada\"}", route("/nowhere", "u_ada", null, "u_ada", "u_offline"));
        // An `as` not signed in here is ignored.
        assertEquals("{\"id\":\"u_ada\"}", route("/shared", "u_ada", "u_stranger"));
        // A page being added (no account yet): whoever can see it.
        assertEquals("{\"id\":\"u_nisada\"}", route("/studio/launch/tasks/12", null, null));
    }
}
