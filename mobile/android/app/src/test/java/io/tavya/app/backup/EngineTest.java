package io.tavya.app.backup;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.time.Instant;
import java.util.TimeZone;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.After;
import org.junit.Before;
import org.junit.Test;

/** The engine against a stand-in tavya (FakeTavya) and photos in memory. */
public class EngineTest {

    static final long DEC = Instant.parse("2026-12-14T10:00:00Z").toEpochMilli();
    static final long NOV = Instant.parse("2026-11-02T08:00:00Z").toEpochMilli();

    File dir;
    FakeTavya tavya;
    MemoryLibrary photos;
    Settings settings;
    final long[] clock = { DEC + 86_400_000L };
    boolean wifi = true;
    String token = "good";
    final List<Status> heard = new ArrayList<>();

    final Device device = new Device() {
        @Override public long now() { return clock[0]; }
        @Override public TimeZone zone() { return TimeZone.getTimeZone("Europe/Berlin"); }
        @Override public boolean onAllowedNetwork(boolean wifiOnly) { return wifi || !wifiOnly; }
        @Override public void sleep(long ms) { clock[0] += ms; }
    };

    String account = null;
    final Tokens tokens = new Tokens() {
        @Override public String token() throws SignedOut { if (token == null) throw new SignedOut("Signed out"); return token; }
        @Override public void forget() {}
        @Override public String account() { return account; }
    };

    @Before
    public void setUp() throws IOException {
        dir = Files.createTempDirectory("camera-backup").toFile();
        tavya = new FakeTavya();
        photos = new MemoryLibrary();
        settings = new Settings();
        settings.enabled = true;
        settings.projectId = "p1";
        settings.organizationId = "o1";
        settings.since = 0;
    }

    @After
    public void tearDown() {
        for (File f : dir.listFiles()) f.delete();
        dir.delete();
    }

    static byte[] bytes(String text, int size) {
        byte[] out = new byte[size];
        byte[] seed = text.getBytes(StandardCharsets.UTF_8);
        for (int i = 0; i < size; i++) out[i] = (byte) (seed[i % seed.length] + i / seed.length);
        return out;
    }

    Status run() throws IOException { return run(false); }

    Status run(boolean manual) throws IOException {
        RecordStore store = new RecordStore(new File(dir, "records-p1.log"));
        Server server = new Server(tavya, "https://tavya.test", "p1", "o1", tokens);
        Engine engine = new Engine(settings, store, photos, server, device, heard::add);
        engine.parallel = 1;
        try { return engine.run(Long.MAX_VALUE, manual); }
        finally { store.close(); }
    }

    @Test
    public void backsUpEachPhotoOnceIntoItsMonthFolderThroughResumableUploads() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 40_000), false)
              .put("image:2", "IMG_0002.JPG", NOV, bytes("two", 30_000), false)
              .put("video:3", "VID_0003.MOV", DEC, bytes("three", 90_000), true);
        Status status = run();
        assertEquals("done", status.state);
        assertEquals(3, status.done);
        assertEquals(3, status.total);
        assertArrayEquals(bytes("one", 40_000), tavya.files.get("Camera/2026/12/IMG_0001.HEIC").get(0));
        assertArrayEquals(bytes("two", 30_000), tavya.files.get("Camera/2026/11/IMG_0002.JPG").get(0));
        assertArrayEquals(bytes("three", 90_000), tavya.files.get("Camera/2026/12/VID_0003.MOV").get(0));
        // Through tus: one creation per file, and the files written as new files (expect: null) in one batch.
        assertEquals(3, tavya.count("POST /api/projects/p1/files/uploads"));
        assertEquals(1, tavya.count("POST /api/projects/p1/files/changes"));
        for (Map<String, Object> op : tavya.ops) { assertTrue(op.containsKey("expect")); assertNull(op.get("expect")); }
        // Progress was heard while it went.
        assertTrue(heard.stream().anyMatch(s -> "uploading".equals(s.state) && s.done == 1 && s.total == 3));

        // Run again: nothing is sent, nothing is read.
        int requests = tavya.requests.size(), opened = photos.opened;
        Status again = run();
        assertEquals("done", again.state);
        assertEquals(0, again.total);
        assertEquals(requests, tavya.requests.size());
        assertEquals(opened, photos.opened);
    }

    @Test
    public void anEditedPhotoBecomesANewVersionOfTheSameFileAndSameBytesAreNeverSentAgain() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 40_000), false);
        run();
        // Edited on the phone: new bytes, same asset.
        photos.edit("image:1", bytes("one, brighter", 41_000));
        assertEquals(1, run().done);
        List<byte[]> versions = tavya.files.get("Camera/2026/12/IMG_0001.HEIC");
        assertEquals(2, versions.size());
        assertArrayEquals(bytes("one, brighter", 41_000), versions.get(1));
        assertFalse("a new version, not a new file", tavya.ops.get(1).containsKey("expect"));
        // Touched (favourited) but the same bytes: read to check, never sent.
        photos.edit("image:1", bytes("one, brighter", 41_000));
        long received = tavya.bytesReceived;
        Status status = run();
        assertEquals(0, status.done);
        assertEquals(received, tavya.bytesReceived);
        assertEquals(2, tavya.files.get("Camera/2026/12/IMG_0001.HEIC").size());
    }

    @Test
    public void aNameTakenByAnotherFileGetsTheAssetsSuffixAndTheSameFileIsAdopted() throws IOException {
        // Another phone's IMG_0001.HEIC is there already (other bytes, other size).
        tavya.files.put("Camera/2026/12/IMG_0001.HEIC", new ArrayList<>(List.of(bytes("theirs", 1_000))));
        // And this phone's IMG_0002 from before a reinstall: same name, same size.
        tavya.files.put("Camera/2026/12/IMG_0002.HEIC", new ArrayList<>(List.of(bytes("mine", 2_000))));
        photos.put("image:1042", "IMG_0001.HEIC", DEC, bytes("ours", 5_000), false)
              .put("image:2", "IMG_0002.HEIC", DEC, bytes("mine", 2_000), false);
        Status status = run();
        assertEquals("done", status.state);
        assertArrayEquals(bytes("ours", 5_000), tavya.files.get("Camera/2026/12/IMG_0001 (d9529d).HEIC").get(0));
        assertEquals(1, tavya.files.get("Camera/2026/12/IMG_0001.HEIC").size());
        assertEquals("adopted, not sent", 1, tavya.files.get("Camera/2026/12/IMG_0002.HEIC").size());
        assertEquals(1, tavya.count("POST /api/projects/p1/files/uploads"));
        // The month folder was listed once for both.
        assertEquals(1, tavya.count("GET /api/projects/p1/files?"));
    }

    @Test
    public void aFullStorageStopsBackupWithoutRetryingInALoopAndResumesWhenThereIsRoom() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 40_000), false);
        tavya.full = true;
        Status stopped = run();
        assertEquals("stopped", stopped.state);
        assertEquals("storage-full", stopped.reason);
        assertEquals(clock[0] + 900_000, stopped.next);
        int requests = tavya.requests.size();
        // Woken again before its time (a new photo, the app opened): no request at all.
        photos.put("image:2", "IMG_0002.HEIC", DEC, bytes("two", 1_000), false);
        assertEquals("storage-full", run().reason);
        assertEquals(requests, tavya.requests.size());
        // Its time comes: one look at the meter (a read), still full, the next look later.
        clock[0] += 900_000;
        Status still = run();
        assertEquals("storage-full", still.reason);
        assertEquals(clock[0] + 1_800_000, still.next);
        assertEquals(requests + 1, tavya.requests.size());
        assertTrue(tavya.requests.get(requests).startsWith("GET /api/organizations/o1/storage-usage"));
        // Room again: it goes on by itself at its next look.
        tavya.full = false;
        clock[0] += 1_800_000;
        Status resumed = run();
        assertEquals("done", resumed.state);
        assertEquals(2, tavya.files.size());
    }

    @Test
    public void aFullStorageWhenWritingKeepsTheSentBytesForLater() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 40_000), false);
        tavya.commitStatus = 507;
        tavya.commitStatusTimes = 1;
        assertEquals("storage-full", run().reason);
        long received = tavya.bytesReceived;
        Status resumed = run(true); // the person taps the status: looked at once, at once
        assertEquals("done", resumed.state);
        assertEquals("the upload was written, not sent again", received, tavya.bytesReceived);
        assertEquals(1, tavya.files.size());
    }

    @Test
    public void signingOutStopsItUntilTheAppIsSignedInAgain() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false);
        token = null;
        Status stopped = run();
        assertEquals("stopped", stopped.state);
        assertEquals("signed-out", stopped.reason);
        assertTrue(tavya.requests.isEmpty());
        // A token the server no longer takes is a sign-out too.
        token = "revoked";
        assertEquals("signed-out", run().reason);
        token = "good";
        assertEquals("done", run().state);
    }

    @Test
    public void lostWriteAccessStopsWithItsReasonAndIsTriedAgainLater() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false);
        tavya.createStatus = 404;
        Status stopped = run();
        assertEquals("no-permission", stopped.reason);
        assertEquals(clock[0] + 3_600_000, stopped.next);
        int requests = tavya.requests.size();
        assertEquals("no-permission", run().reason);
        assertEquals(requests, tavya.requests.size());
        tavya.createStatus = 0;
        clock[0] += 3_600_000;
        assertEquals("done", run().state);
    }

    @Test
    public void aDroppedConnectionResumesWhereTheServerStoppedAndAKilledAppResumesTheSameUpload() throws IOException {
        byte[] video = bytes("long video", 20 * 1024 * 1024 + 123);
        photos.put("video:9", "VID_0009.MP4", DEC, video, true);
        // The connection drops 3 MiB into the first part: what arrived is kept, the rest follows.
        tavya.dropPartAfter = 3 * 1024 * 1024;
        Status status = run();
        assertEquals("done", status.state);
        assertArrayEquals(video, tavya.files.get("Camera/2026/12/VID_0009.MP4").get(0));
        assertEquals("nothing was sent twice", video.length, tavya.bytesReceived);
        assertEquals(1, tavya.count("POST /api/projects/p1/files/uploads"));

        // Killed mid-upload: a new engine (a new process) finds the upload it made and asks where it is.
        byte[] second = bytes("second video", 20 * 1024 * 1024);
        photos.put("video:10", "VID_0010.MP4", DEC, second, true);
        tavya.dropPartAfter = 5 * 1024 * 1024;
        Engine.killAfterDrop = true; // a test hook: the drop ends the process instead of being retried
        try { run(); } catch (Engine.Killed expected) { /* the app was killed */ } finally { Engine.killAfterDrop = false; }
        long before = tavya.bytesReceived;
        assertEquals("done", run().state);
        assertArrayEquals(second, tavya.files.get("Camera/2026/12/VID_0010.MP4").get(0));
        assertEquals("resumed at the server's offset: no byte re-sent", second.length - 5 * 1024 * 1024, tavya.bytesReceived - before);
        assertEquals(2, tavya.count("POST /api/projects/p1/files/uploads"));
        assertTrue(tavya.count("HEAD /api/projects/p1/files/uploads/u2") >= 1);
    }

    @Test
    public void waitsForWifiWhenAskedToAndRespectsVideosAndTheFirstRunsChoice() throws IOException {
        photos.put("image:1", "OLD.JPG", NOV, bytes("old", 1_000), false)
              .put("image:2", "NEW.JPG", DEC, bytes("new", 1_000), false)
              .put("video:3", "NEW.MOV", DEC, bytes("clip", 1_000), true);
        settings.wifiOnly = true;
        settings.videos = false;
        settings.since = DEC - 1; // "Only new ones from now"
        wifi = false;
        Status waiting = run();
        assertEquals("waiting", waiting.state);
        assertEquals("wifi", waiting.reason);
        assertTrue(tavya.requests.isEmpty());
        wifi = true;
        assertEquals("done", run().state);
        assertEquals(List.of("Camera/2026/12/NEW.JPG"), new ArrayList<>(tavya.files.keySet()));
        // Videos turned on later: the clip from before goes too.
        settings.videos = true;
        assertEquals(1, run().done);
        assertTrue(tavya.files.containsKey("Camera/2026/12/NEW.MOV"));
    }

    @Test
    public void deletingOnThePhoneNeverDeletesInTavya() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false)
              .put("image:2", "IMG_0002.HEIC", DEC, bytes("two", 4_000), false);
        run();
        photos.delete("image:1");
        photos.put("image:3", "IMG_0003.HEIC", DEC, bytes("three", 4_000), false);
        run();
        assertEquals(3, tavya.files.size());
        for (Map<String, Object> op : tavya.ops) assertEquals("write", op.get("op"));
        for (String request : tavya.requests) assertFalse(request, request.startsWith("DELETE"));
    }

    @Test
    public void aPhotoDeletedBeforeItWentIsForgotten() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false);
        wifi = false;
        settings.wifiOnly = true;
        run();
        photos.delete("image:1");
        wifi = true;
        Status status = run();
        assertEquals("done", status.state);
        assertTrue(tavya.files.isEmpty());
    }

    @Test
    public void aBusyRepositoryIsWaitedOutAndARaceForANameIsRenamed() throws IOException {
        photos.put("image:1042", "IMG_0001.HEIC", DEC, bytes("ours", 5_000), false);
        // 409 with nothing at the path: busy, try again.
        tavya.commitStatus = 409;
        tavya.commitStatusTimes = 1;
        assertEquals("done", run().state);
        assertTrue(tavya.files.containsKey("Camera/2026/12/IMG_0001.HEIC"));

        // Another phone writes IMG_0005.HEIC after the listing: the commit's 409 renames ours.
        photos.put("image:1042b", "IMG_0005.HEIC", DEC, bytes("ours too", 5_000), false);
        Engine.beforeCommit = () -> tavya.files.put("Camera/2026/12/IMG_0005.HEIC", new ArrayList<>(List.of(bytes("theirs", 10))));
        try { assertEquals("done", run().state); } finally { Engine.beforeCommit = null; }
        assertEquals(1, tavya.files.get("Camera/2026/12/IMG_0005.HEIC").size());
        assertTrue(tavya.files.containsKey("Camera/2026/12/" + Names.clash("IMG_0005.HEIC", "image:1042b", false)));
    }

    @Test
    public void aPhotoTavyaRefusesIsSkippedAfterThreeTriesWithoutStoppingTheRest() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false);
        tavya.createStatus = 400;
        Status first = run();
        assertEquals(0, first.done);
        run();
        Status third = run();
        assertEquals(1, third.skipped);
        tavya.createStatus = 0;
        photos.put("image:2", "IMG_0002.HEIC", DEC, bytes("two", 4_000), false);
        Status after = run();
        assertEquals("done", after.state);
        assertEquals(1, after.done);
        assertEquals(1, after.skipped);
        assertFalse(tavya.files.containsKey("Camera/2026/12/IMG_0001.HEIC"));
    }

    @Test
    public void noPhotoAccessStopsWithItsReason() throws IOException {
        photos.access = Access.DENIED;
        Status status = run();
        assertEquals("stopped", status.state);
        assertEquals("no-photos", status.reason);
        assertTrue(tavya.requests.isEmpty());
    }

    @Test
    public void turnedOffItDoesNothing() throws IOException {
        settings.enabled = false;
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false);
        assertEquals("off", run().state);
        assertTrue(tavya.requests.isEmpty());
    }

    @Test
    public void stopsBetweenFilesAtItsDeadlineAndTheRestWaits() throws IOException {
        for (int i = 0; i < 5; i++) photos.put("image:" + i, "IMG_" + i + ".JPG", DEC + i, bytes("p" + i, 2_000), false);
        RecordStore store = new RecordStore(new File(dir, "records-p1.log"));
        Engine engine = new Engine(settings, store, photos, new Server(tavya, "https://tavya.test", "p1", "o1", tokens), device, heard::add);
        engine.parallel = 1;
        // Each file takes a "minute" of the device's clock.
        Engine.afterFile = () -> clock[0] += 60_000;
        Status status;
        try { status = engine.run(clock[0] + 150_000, false); } finally { Engine.afterFile = null; store.close(); }
        assertEquals("uploading", status.state);
        assertTrue(status.done >= 2 && status.done < 5);
        assertEquals(5, status.total);
        assertEquals("newest first", status.done, tavya.files.size());
        assertTrue(tavya.files.containsKey("Camera/2026/12/IMG_4.JPG"));
        assertEquals("done", run().state);
        assertEquals(5, tavya.files.size());
    }

    @Test
    public void aCommitWhoseReplyIsLostIsAdoptedNotUploadedAgain() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 40_000), false)
              .put("image:2", "IMG_0002.HEIC", DEC, bytes("two", 30_000), false)
              .put("image:3", "IMG_0003.HEIC", DEC, bytes("three", 20_000), false);
        tavya.loseCommitReplies = 1;
        Status status = run();
        assertEquals("done", status.state);
        assertEquals(3, status.done);
        assertEquals(List.of("Camera/2026/12/IMG_0001.HEIC", "Camera/2026/12/IMG_0002.HEIC", "Camera/2026/12/IMG_0003.HEIC"), new ArrayList<>(tavya.files.keySet()));
        for (List<byte[]> versions : tavya.files.values()) assertEquals(1, versions.size());
        assertEquals("every byte sent once", 90_000, tavya.bytesReceived);
        assertEquals(1, tavya.commits);
        // And nothing more on the next run.
        long received = tavya.bytesReceived;
        assertEquals(0, run().total);
        assertEquals(received, tavya.bytesReceived);
    }

    @Test
    public void killedAfterTheCommitBeforeRecordingItTheNextRunAdoptsTheFiles() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 40_000), false)
              .put("image:2", "IMG_0002.HEIC", DEC, bytes("two", 30_000), false);
        Engine.killAfterCommit = true;
        try { run(); } catch (Engine.Killed expected) { /* the app was killed */ } finally { Engine.killAfterCommit = false; }
        assertEquals(2, tavya.files.size());
        long received = tavya.bytesReceived;
        Status status = run();
        assertEquals("done", status.state);
        assertEquals(2, tavya.files.size());
        for (List<byte[]> versions : tavya.files.values()) assertEquals(1, versions.size());
        assertEquals("nothing sent again", received, tavya.bytesReceived);
        assertEquals(0, tavya.count("POST /api/projects/p1/files/uploads") - 2);
    }

    @Test
    public void anEditWhoseCommitReplyIsLostIsOneNewVersion() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 40_000), false);
        run();
        photos.edit("image:1", bytes("one, brighter", 41_000));
        tavya.loseCommitReplies = 1;
        assertEquals("done", run().state);
        assertEquals(2, tavya.files.get("Camera/2026/12/IMG_0001.HEIC").size());
        assertEquals(1, tavya.files.size());
    }

    @Test
    public void aFileThereWithTheSameNameAndSizeButOtherBytesIsNotAdopted() throws IOException {
        tavya.files.put("Camera/2026/12/IMG_0001.HEIC", new ArrayList<>(List.of(bytes("theirs", 5_000))));
        photos.put("image:1042", "IMG_0001.HEIC", DEC, bytes("ours", 5_000), false);
        assertEquals("done", run().state);
        assertArrayEquals(bytes("ours", 5_000), tavya.files.get("Camera/2026/12/IMG_0001 (d9529d).HEIC").get(0));
        assertArrayEquals(bytes("theirs", 5_000), tavya.files.get("Camera/2026/12/IMG_0001.HEIC").get(0));
    }

    @Test
    public void aPhotoThePhoneCannotReadIsTriedAgainLaterNeverSkipped() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false)
              .put("image:2", "IMG_0002.HEIC", DEC - 1, bytes("two", 4_000), false);
        photos.unreadable.add("image:1");
        Status first = run();
        assertEquals("done", first.state);
        assertEquals(1, first.done);
        assertEquals(0, first.skipped);
        assertEquals(1, first.unread);
        // At once again: not read again before its wait.
        int opened = photos.opened;
        Status again = run();
        assertEquals(opened, photos.opened);
        assertEquals(1, again.unread);
        // Many failures still never skip it; once readable it goes.
        for (int i = 0; i < 5; i++) { clock[0] += 7 * 3_600_000L; run(); }
        assertEquals(0, run().skipped);
        photos.unreadable.clear();
        clock[0] += 7 * 3_600_000L;
        Status later = run();
        assertEquals(1, later.done);
        assertEquals(0, later.unread);
        assertEquals(2, tavya.files.size());
    }

    @Test
    public void photosChosenLaterUnderLimitedAccessAreFound() throws IOException {
        photos.access = Access.LIMITED;
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false);
        run();
        // The person chooses one more photo: it was on the phone all along (no new change).
        photos.reveal("image:2", "IMG_0002.HEIC", DEC, bytes("two", 4_000));
        assertEquals(1, run().done);
        assertEquals(2, tavya.files.size());
    }

    @Test
    public void cancelledItStopsBetweenFilesAndTheRestWaits() throws IOException {
        for (int i = 0; i < 4; i++) photos.put("image:" + i, "IMG_" + i + ".JPG", DEC + i, bytes("p" + i, 2_000), false);
        RecordStore store = new RecordStore(new File(dir, "records-p1.log"));
        Engine engine = new Engine(settings, store, photos, new Server(tavya, "https://tavya.test", "p1", "o1", tokens), device, heard::add);
        engine.parallel = 1;
        Engine.afterFile = engine::cancel;
        Status status;
        try { status = engine.run(Long.MAX_VALUE, false); } finally { Engine.afterFile = null; store.close(); }
        assertEquals("uploading", status.state);
        assertEquals(1, status.done);
        assertEquals("what was sent is written", 1, tavya.files.size());
        assertEquals("done", run().state);
        assertEquals(4, tavya.files.size());
    }

    @Test
    public void anotherAccountOnThePhoneStopsItUntilTheConsoleSaysWhose() throws IOException {
        photos.put("image:1", "IMG_0001.HEIC", DEC, bytes("one", 4_000), false);
        settings.grant = "grant-of-a";
        account = "grant-of-b";
        Status stopped = run();
        assertEquals("stopped", stopped.state);
        assertEquals("other-account", stopped.reason);
        assertTrue(tavya.requests.isEmpty());
        account = "grant-of-a";
        assertEquals("done", run().state);
    }

    @Test
    public void aNameTakenAtEveryCandidateSkipsOnlyThatFile() throws IOException {
        photos.put("image:7", "IMG_0007.HEIC", DEC, bytes("seven", 5_000), false)
              .put("image:8", "IMG_0008.HEIC", DEC, bytes("eight", 5_000), false);
        Engine.beforeCommit = () -> {
            tavya.files.put("Camera/2026/12/IMG_0007.HEIC", new ArrayList<>(List.of(bytes("a", 10))));
            tavya.files.put("Camera/2026/12/" + Names.clash("IMG_0007.HEIC", "image:7", false), new ArrayList<>(List.of(bytes("b", 11))));
            tavya.files.put("Camera/2026/12/" + Names.clash("IMG_0007.HEIC", "image:7", true), new ArrayList<>(List.of(bytes("c", 12))));
        };
        Status status;
        try { status = run(); } finally { Engine.beforeCommit = null; }
        assertEquals("done", status.state);
        assertArrayEquals(bytes("eight", 5_000), tavya.files.get("Camera/2026/12/IMG_0008.HEIC").get(0));
        assertEquals(1, tavya.files.get("Camera/2026/12/IMG_0007.HEIC").size());
    }
}
