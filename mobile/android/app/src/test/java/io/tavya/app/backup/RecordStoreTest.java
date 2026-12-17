package io.tavya.app.backup;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import java.io.File;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.List;
import org.junit.Test;

/** The per-device record: one line per change, read back after a kill, compacted as it grows. */
public class RecordStoreTest {

    @Test
    public void keepsRecordsAndMetaAcrossReopeningAndIgnoresAHalfWrittenLastLine() throws Exception {
        File file = File.createTempFile("records", ".log");
        try {
            RecordStore store = new RecordStore(file);
            Record a = new Record("image:1", "IMG_0001.HEIC", 10, 100, "s1", false);
            store.put(a);
            Record b = new Record("image:2", "IMG_0002.HEIC", 20, 200, "s2", true);
            store.put(b);
            a.state = Record.DONE;
            a.fp = "ab";
            a.path = "Camera/2026/12/IMG_0001.HEIC";
            store.put(a);
            store.meta("cursor", "42");
            store.remove("image:2");
            store.close();
            // A kill in the middle of a line.
            try (FileOutputStream out = new FileOutputStream(file, true)) { out.write("{\"k\":\"image:3\",\"n\":\"IMG".getBytes(StandardCharsets.UTF_8)); }

            RecordStore again = new RecordStore(file);
            Record read = again.get("image:1");
            assertEquals(Record.DONE, read.state);
            assertEquals("ab", read.fp);
            assertEquals("Camera/2026/12/IMG_0001.HEIC", read.path);
            assertNull(again.get("image:2"));
            assertNull(again.get("image:3"));
            assertEquals("42", again.meta("cursor"));
            // New lines after the torn one still read back.
            again.put(new Record("image:4", "IMG_0004.HEIC", 40, 400, "s4", false));
            again.close();
            RecordStore third = new RecordStore(file);
            assertEquals("IMG_0004.HEIC", third.get("image:4").name);
            assertEquals(2, third.size());
            third.close();
        } finally {
            file.delete();
        }
    }

    @Test
    public void compactsWhenMostLinesAreHistory() throws Exception {
        File file = File.createTempFile("records", ".log");
        try {
            RecordStore store = new RecordStore(file);
            Record r = new Record("image:1", "IMG_0001.HEIC", 10, 100, "s1", false);
            for (int i = 0; i < 5_000; i++) { r.sig = "s" + i; store.put(r); }
            store.close();
            List<String> lines = Files.readAllLines(file.toPath());
            assertTrue("compacted: " + lines.size(), lines.size() < 2_100);
            RecordStore again = new RecordStore(file);
            assertEquals("s4999", again.get("image:1").sig);
            again.close();
        } finally {
            file.delete();
        }
    }

    @Test
    public void listsWhatIsLeftNewestFirst() throws Exception {
        File file = File.createTempFile("records", ".log");
        try {
            RecordStore store = new RecordStore(file);
            store.put(new Record("a", "a.jpg", 10, 1, "s", false));
            store.put(new Record("b", "b.jpg", 30, 1, "s", false));
            Record done = new Record("c", "c.jpg", 20, 1, "s", false);
            done.state = Record.DONE;
            store.put(done);
            store.put(new Record("d", "d.jpg", 20, 1, "s", false));
            List<Record> pending = store.pending();
            assertEquals("b", pending.get(0).key);
            assertEquals("d", pending.get(1).key);
            assertEquals("a", pending.get(2).key);
            assertEquals(3, pending.size());
            store.close();
        } finally {
            file.delete();
        }
    }
}
