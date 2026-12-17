package io.tavya.app;

import static org.junit.Assert.assertArrayEquals;
import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.provider.MediaStore;
import androidx.test.core.app.ApplicationProvider;
import androidx.test.ext.junit.runners.AndroidJUnit4;
import androidx.test.rule.GrantPermissionRule;
import io.tavya.app.backup.Asset;
import io.tavya.app.backup.Engine;
import io.tavya.app.backup.Library;
import io.tavya.app.backup.RecordStore;
import io.tavya.app.backup.Server;
import io.tavya.app.backup.Settings;
import io.tavya.app.backup.Status;
import io.tavya.app.backup.Tokens;
import io.tavya.app.backup.UrlHttp;
import java.io.File;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.Random;
import okhttp3.mockwebserver.Dispatcher;
import okhttp3.mockwebserver.MockResponse;
import okhttp3.mockwebserver.MockWebServer;
import okhttp3.mockwebserver.RecordedRequest;
import org.junit.After;
import org.junit.Before;
import org.junit.Rule;
import org.junit.Test;
import org.junit.runner.RunWith;

/**
 * Camera backup on a real Android (an emulator in CI, mobile.yml): photos put
 * into MediaStore are found by MediaStoreLibrary (only what changed, on
 * Android 11+), read back as their original bytes, and sent by the shared
 * engine over Android's own HttpURLConnection (tus parts as POST with
 * X-HTTP-Method-Override) to a stand-in tavya.
 */
@RunWith(AndroidJUnit4.class)
public class CameraBackupDeviceTest {

    @Rule
    public GrantPermissionRule photos = Build.VERSION.SDK_INT >= 33
        ? GrantPermissionRule.grant(Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO)
        : GrantPermissionRule.grant(Manifest.permission.READ_EXTERNAL_STORAGE);

    private final Context context = ApplicationProvider.getApplicationContext();
    private final ContentResolver resolver = context.getContentResolver();
    private final List<Uri> made = new ArrayList<>();
    private final Map<String, byte[]> files = new HashMap<>();
    private final Map<String, java.io.ByteArrayOutputStream> uploads = new HashMap<>();
    private final Map<String, String> uploadPaths = new HashMap<>();
    private MockWebServer tavya;

    @Before
    public void serve() throws Exception {
        tavya = new MockWebServer();
        tavya.setDispatcher(new Dispatcher() {
            @Override public MockResponse dispatch(RecordedRequest request) {
                synchronized (CameraBackupDeviceTest.this) {
                    String path = request.getPath();
                    String method = request.getMethod();
                    if ("PATCH".equals(request.getHeader("x-http-method-override"))) method = "PATCH";
                    if (path.startsWith("/api/projects/p1/files?")) return new MockResponse().setResponseCode(404).setBody("{}");
                    if (path.equals("/api/projects/p1/files/uploads") && method.equals("POST")) {
                        String id = "u" + (uploads.size() + 1);
                        uploads.put(id, new java.io.ByteArrayOutputStream());
                        String meta = request.getHeader("upload-metadata");
                        String b64 = meta.split(",")[0].split(" ")[1];
                        uploadPaths.put(id, new String(android.util.Base64.decode(b64, android.util.Base64.DEFAULT)));
                        return new MockResponse().setResponseCode(201).setHeader("location", "/api/projects/p1/files/uploads/" + id);
                    }
                    if (path.startsWith("/api/projects/p1/files/uploads/")) {
                        java.io.ByteArrayOutputStream bytes = uploads.get(path.substring(path.lastIndexOf('/') + 1));
                        if (method.equals("HEAD")) return new MockResponse().setResponseCode(200).setHeader("upload-offset", bytes.size());
                        if (method.equals("PATCH")) {
                            try { bytes.write(request.getBody().readByteArray()); } catch (Exception e) { return new MockResponse().setResponseCode(500); }
                            return new MockResponse().setResponseCode(204).setHeader("upload-offset", bytes.size());
                        }
                    }
                    if (path.equals("/api/projects/p1/files/changes")) {
                        String body = request.getBody().readUtf8();
                        for (Map.Entry<String, String> u : uploadPaths.entrySet())
                            if (body.contains("\"upload\":\"" + u.getKey() + "\"")) files.put(u.getValue(), uploads.get(u.getKey()).toByteArray());
                        return new MockResponse().setResponseCode(200).setBody("{\"commits\":[]}");
                    }
                    return new MockResponse().setResponseCode(404).setBody("{}");
                }
            }
        });
        tavya.start();
    }

    @After
    public void clean() throws Exception {
        for (Uri uri : made) resolver.delete(uri, null, null);
        tavya.shutdown();
    }

    private byte[] photo(String name, long taken, int size) throws Exception { return photo(name, taken, size, "DCIM/tavya-camera-backup-test"); }

    private byte[] photo(String name, long taken, int size, String folder) throws Exception {
        byte[] bytes = new byte[size];
        new Random(name.hashCode()).nextBytes(bytes);
        bytes[0] = (byte) 0xFF; bytes[1] = (byte) 0xD8; // a JPEG's first bytes
        ContentValues values = new ContentValues();
        values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
        values.put(MediaStore.MediaColumns.MIME_TYPE, "image/jpeg");
        values.put(MediaStore.Images.ImageColumns.DATE_TAKEN, taken);
        if (Build.VERSION.SDK_INT >= 29) values.put(MediaStore.MediaColumns.RELATIVE_PATH, folder);
        Uri uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values);
        made.add(uri);
        try (OutputStream out = resolver.openOutputStream(uri)) { out.write(bytes); }
        return bytes;
    }

    /** When MediaStore says it was taken: its scanner reads the file (EXIF, else the file's time), whatever was inserted. */
    private long takenOf(Uri uri) {
        try (android.database.Cursor c = resolver.query(uri, new String[] { MediaStore.Images.ImageColumns.DATE_TAKEN, MediaStore.MediaColumns.DATE_ADDED }, null, null, null)) {
            c.moveToFirst();
            long taken = c.getLong(0);
            return taken > 0 ? taken : c.getLong(1) * 1000L;
        }
    }

    private Asset find(List<Asset> assets, String name) {
        for (Asset a : assets) if (name.equals(a.name)) return a;
        return null;
    }

    @Test
    public void findsWhatChangedReadsTheOriginalsAndSendsThemThroughTheEngine() throws Exception {
        long taken = 1797242400000L; // 2026-12-14 10:00 UTC
        String tag = Long.toHexString(System.nanoTime());
        byte[] one = photo("CB_" + tag + "_1.jpg", taken, 300_000);
        byte[] two = photo("CB_" + tag + "_2.jpg", taken + 1000, 9 * 1024 * 1024 + 7); // two parts

        // A screenshot-like image outside the camera's folder: left out unless asked for.
        photo("CB_" + tag + "_screenshot.jpg", taken, 2_000, "Pictures/Screenshots");
        MediaStoreLibrary library = new MediaStoreLibrary(context);
        Library.Changes all = library.changes(null);
        if (Build.VERSION.SDK_INT >= 29) {
            assertEquals(null, find(all.assets, "CB_" + tag + "_screenshot.jpg"));
            assertTrue(find(new MediaStoreLibrary(context, false).changes(null).assets, "CB_" + tag + "_screenshot.jpg") != null);
        }
        Asset first = find(all.assets, "CB_" + tag + "_1.jpg");
        assertTrue(first != null);
        long taken1 = takenOf(made.get(0)), taken2 = takenOf(made.get(1));
        assertEquals(taken1, first.created);
        assertEquals(300_000, first.size);

        Settings settings = new Settings();
        settings.enabled = true;
        settings.projectId = "p1";
        settings.organizationId = "o1";
        settings.wifiOnly = false;
        settings.since = Math.min(taken1, taken2) - 1; // this test's photos (a fresh emulator has no others)
        Tokens tokens = new Tokens() { @Override public String token() { return "t"; } @Override public void forget() {} };
        File records = new File(context.getCacheDir(), "camera-backup-test-" + tag + ".log");
        try (RecordStore store = new RecordStore(records)) {
            Engine engine = new Engine(settings, store, library,
                new Server(new UrlHttp(), tavya.url("/").toString(), "p1", "o1", tokens), CameraBackup.device(context), null);
            Status status = engine.run(Long.MAX_VALUE, false);
            assertEquals("done", status.state);
        } finally {
            records.delete();
        }
        java.util.TimeZone zone = java.util.TimeZone.getDefault();
        assertArrayEquals(one, files.get(io.tavya.app.backup.Names.folder(taken1, zone) + "/CB_" + tag + "_1.jpg"));
        assertArrayEquals(two, files.get(io.tavya.app.backup.Names.folder(taken2, zone) + "/CB_" + tag + "_2.jpg"));

        if (Build.VERSION.SDK_INT >= 30) {
            // Only what changed since the cursor.
            photo("CB_" + tag + "_3.jpg", taken + 2000, 1_000);
            List<Asset> changed = library.changes(all.cursor).assets;
            assertTrue(find(changed, "CB_" + tag + "_3.jpg") != null);
            assertEquals(null, find(changed, "CB_" + tag + "_1.jpg"));
        }
    }
}
