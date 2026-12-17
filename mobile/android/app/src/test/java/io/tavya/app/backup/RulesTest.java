package io.tavya.app.backup;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.TimeZone;
import java.util.List;
import java.util.Map;
import org.junit.Test;

/**
 * Camera backup's shared rules, from mobile/shared/camera-backup-vectors.json:
 * the iOS engine's tests read the same file, so both apps name, classify and
 * back off alike.
 */
public class RulesTest {

    @SuppressWarnings("unchecked")
    static Map<String, Object> vectors() throws Exception {
        File file = new File("../../shared/camera-backup-vectors.json");
        if (!file.exists()) file = new File("mobile/shared/camera-backup-vectors.json");
        return (Map<String, Object>) Json.parse(new String(Files.readAllBytes(file.toPath()), StandardCharsets.UTF_8));
    }

    @SuppressWarnings("unchecked")
    static List<Map<String, Object>> list(String name) throws Exception { return (List<Map<String, Object>>) vectors().get(name); }

    @Test
    public void monthFoldersFollowThePhonesZone() throws Exception {
        for (Map<String, Object> v : list("folders"))
            assertEquals(String.valueOf(v.get("why")), v.get("folder"),
                Names.folder(((Number) v.get("created")).longValue(), TimeZone.getTimeZone((String) v.get("zone"))));
    }

    @Test
    public void namesAreSafeFileNames() throws Exception {
        for (Map<String, Object> v : list("names")) {
            String in = (String) v.get("in"), out = (String) v.get("out");
            if (in.equals("LONGNAME_PLACEHOLDER")) {
                in = "é".repeat(300) + ".heic";
                out = "é".repeat(97) + ".heic"; // 97 × 2 bytes + 5 = 199 ≤ 200
            }
            assertEquals(String.valueOf(v.get("why")), out, Names.safe(in));
            assertTrue(Names.safe(in).getBytes(StandardCharsets.UTF_8).length <= Names.MAX_BYTES);
        }
    }

    @Test
    public void aClashTakesASuffixFromTheAssetNotFromOrder() throws Exception {
        for (Map<String, Object> v : list("clashes")) {
            assertEquals(v.get("out"), Names.clash((String) v.get("name"), (String) v.get("key"), false));
            assertEquals(v.get("long"), Names.clash((String) v.get("name"), (String) v.get("key"), true));
        }
    }

    @Test
    public void everyAnswerHasOneOutcome() throws Exception {
        for (Map<String, Object> v : list("answers"))
            assertEquals(v.get("step") + " " + v.get("status"), v.get("outcome"),
                Policy.outcome(Policy.Step.valueOf(((String) v.get("step")).toUpperCase()), ((Number) v.get("status")).intValue()).id);
    }

    @Test
    public void backoffGrowsAndIsBounded() throws Exception {
        for (Map<String, Object> v : list("backoff")) {
            int attempt = ((Number) v.get("attempt")).intValue();
            long ms = "unreadable".equals(v.get("reason")) ? Policy.readBackoffMs(attempt)
                : Policy.backoffMs(Policy.Outcome.of((String) v.get("reason")), attempt);
            assertEquals(v.get("reason") + " #" + attempt, ((Number) v.get("seconds")).longValue() * 1000, ms);
        }
    }

    @Test
    public void partsLastAboutTwentySecondsWithinBounds() throws Exception {
        for (Map<String, Object> v : list("parts"))
            assertEquals(String.valueOf(v.get("why")), ((Number) v.get("next")).longValue(),
                Policy.nextPart(((Number) v.get("bytes")).longValue(), ((Number) v.get("ms")).longValue()));
    }
}
