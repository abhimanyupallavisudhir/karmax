package io.tavya.app;

import android.Manifest;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.Context;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.ParcelFileDescriptor;
import android.provider.MediaStore;
import io.tavya.app.backup.Access;
import io.tavya.app.backup.Asset;
import io.tavya.app.backup.Json;
import io.tavya.app.backup.Library;
import io.tavya.app.backup.Source;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * The phone's photos and videos for camera backup, from MediaStore.
 *
 * Android 11+ (API 30) reads only what changed: each volume's generation is
 * the cursor (GENERATION_MODIFIED > it), and a new MediaStore version (a
 * rebuilt database) reads everything again. Older phones compare every row's
 * date and size (cheap: no file is opened). The bytes are the originals:
 * MediaStore.setRequireOriginal with ACCESS_MEDIA_LOCATION, so a photo's GPS
 * position is not stripped. Android 14's partial access ("only these photos")
 * is Access.LIMITED: MediaStore then shows only what the person chose.
 */
final class MediaStoreLibrary implements Library {

    private final Context context;
    private final ContentResolver resolver;
    /** Only the camera's folder (DCIM, as Google Photos backs up by default): not screenshots, downloads or messaging apps' media. */
    private final boolean cameraOnly;

    MediaStoreLibrary(Context context) { this(context, true); }

    MediaStoreLibrary(Context context, boolean cameraOnly) {
        this.context = context.getApplicationContext();
        this.resolver = this.context.getContentResolver();
        this.cameraOnly = cameraOnly;
    }

    /** The camera's folder, as each Android version lets a query say it. */
    @SuppressWarnings("deprecation")
    private static String cameraFolder() {
        return Build.VERSION.SDK_INT >= 29 ? MediaStore.MediaColumns.RELATIVE_PATH + " LIKE 'DCIM/%'" : MediaStore.MediaColumns.DATA + " LIKE '%/DCIM/%'";
    }

    static boolean granted(Context context, String permission) {
        return context.checkSelfPermission(permission) == PackageManager.PERMISSION_GRANTED;
    }

    /** The permissions to ask for photo and video access on this Android version. */
    static String[] permissions() {
        if (Build.VERSION.SDK_INT >= 34) return new String[] { Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO,
            Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED, Manifest.permission.ACCESS_MEDIA_LOCATION };
        if (Build.VERSION.SDK_INT >= 33) return new String[] { Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO,
            Manifest.permission.ACCESS_MEDIA_LOCATION };
        if (Build.VERSION.SDK_INT >= 29) return new String[] { Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION };
        return new String[] { Manifest.permission.READ_EXTERNAL_STORAGE };
    }

    static Access access(Context context) {
        if (Build.VERSION.SDK_INT >= 33) {
            if (granted(context, Manifest.permission.READ_MEDIA_IMAGES)) return Access.GRANTED;
            if (Build.VERSION.SDK_INT >= 34 && granted(context, Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED)) return Access.LIMITED;
        } else if (granted(context, Manifest.permission.READ_EXTERNAL_STORAGE)) {
            return Access.GRANTED;
        }
        return context.getSharedPreferences("tavya-camera-backup", Context.MODE_PRIVATE).getBoolean("asked", false) ? Access.DENIED : Access.UNDETERMINED;
    }

    @Override public Access access() { return access(context); }

    /** Photos and videos on the phone (what the person allowed). */
    int count() {
        int n = 0;
        for (String volume : volumes()) for (boolean video : new boolean[] { false, true }) {
            try (Cursor c = resolver.query(collection(volume, video), new String[] { MediaStore.MediaColumns._ID }, cameraOnly ? cameraFolder() : null, null, null)) {
                if (c != null) n += c.getCount();
            } catch (RuntimeException ignored) { /* a volume that went away */ }
        }
        return n;
    }

    private Set<String> volumes() {
        if (Build.VERSION.SDK_INT >= 29) return MediaStore.getExternalVolumeNames(context);
        return java.util.Collections.singleton("external");
    }

    private static Uri collection(String volume, boolean video) {
        if (Build.VERSION.SDK_INT >= 29)
            return video ? MediaStore.Video.Media.getContentUri(volume) : MediaStore.Images.Media.getContentUri(volume);
        return video ? MediaStore.Video.Media.EXTERNAL_CONTENT_URI : MediaStore.Images.Media.EXTERNAL_CONTENT_URI;
    }

    @Override
    public Changes changes(String cursor) throws IOException {
        Map<String, Long> since = new LinkedHashMap<>();
        String version = Build.VERSION.SDK_INT >= 30 ? MediaStore.getVersion(context) : null;
        Object parsed = null;
        if (cursor != null) try { parsed = Json.parse(cursor); } catch (RuntimeException ignored) { /* read everything */ }
        boolean incremental = version != null && parsed instanceof Map && version.equals(Json.str(parsed, "v"));
        if (incremental) {
            Object generations = ((Map<?, ?>) parsed).get("g");
            if (generations instanceof Map) for (Map.Entry<?, ?> e : ((Map<?, ?>) generations).entrySet())
                if (e.getValue() instanceof Number) since.put(String.valueOf(e.getKey()), ((Number) e.getValue()).longValue());
        }
        List<Asset> assets = new ArrayList<>();
        StringBuilder next = new StringBuilder("{\"v\":").append(Json.quote(version)).append(",\"g\":{");
        boolean first = true;
        for (String volume : volumes()) {
            long generation = Build.VERSION.SDK_INT >= 30 ? MediaStore.getGeneration(context, volume) : 0;
            Long from = since.get(volume);
            for (boolean video : new boolean[] { false, true }) query(volume, video, incremental && from != null ? from : -1, assets);
            if (!first) next.append(',');
            first = false;
            next.append(Json.quote(volume)).append(':').append(generation);
        }
        next.append("}}");
        // Before Android 11 there is no generation to start from: every run compares every row.
        return new Changes(assets, Build.VERSION.SDK_INT >= 30 ? next.toString() : null);
    }

    private void query(String volume, boolean video, long sinceGeneration, List<Asset> out) {
        List<String> columns = new ArrayList<>();
        columns.add(MediaStore.MediaColumns._ID);
        columns.add(MediaStore.MediaColumns.DISPLAY_NAME);
        columns.add(MediaStore.MediaColumns.DATE_ADDED);
        columns.add(MediaStore.MediaColumns.DATE_MODIFIED);
        columns.add(MediaStore.MediaColumns.SIZE);
        columns.add(video ? MediaStore.Video.VideoColumns.DATE_TAKEN : MediaStore.Images.ImageColumns.DATE_TAKEN);
        if (Build.VERSION.SDK_INT >= 30) columns.add(MediaStore.MediaColumns.GENERATION_MODIFIED);
        String selection = null;
        String[] args = null;
        if (Build.VERSION.SDK_INT >= 29) selection = MediaStore.MediaColumns.IS_PENDING + " = 0";
        if (cameraOnly) selection = (selection == null ? "" : selection + " AND ") + cameraFolder();
        if (sinceGeneration >= 0) {
            selection = (selection == null ? "" : selection + " AND ") + MediaStore.MediaColumns.GENERATION_MODIFIED + " > ?";
            args = new String[] { String.valueOf(sinceGeneration) };
        }
        try (Cursor c = resolver.query(collection(volume, video), columns.toArray(new String[0]), selection, args, null)) {
            if (c == null) return;
            int id = c.getColumnIndexOrThrow(MediaStore.MediaColumns._ID);
            int name = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DISPLAY_NAME);
            int added = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_ADDED);
            int modified = c.getColumnIndexOrThrow(MediaStore.MediaColumns.DATE_MODIFIED);
            int size = c.getColumnIndexOrThrow(MediaStore.MediaColumns.SIZE);
            int taken = c.getColumnIndexOrThrow(video ? MediaStore.Video.VideoColumns.DATE_TAKEN : MediaStore.Images.ImageColumns.DATE_TAKEN);
            int generation = Build.VERSION.SDK_INT >= 30 ? c.getColumnIndex(MediaStore.MediaColumns.GENERATION_MODIFIED) : -1;
            while (c.moveToNext()) {
                long takenMs = c.isNull(taken) ? 0 : c.getLong(taken);
                long created = takenMs > 0 ? takenMs : c.getLong(added) * 1000L;
                String sig = c.getLong(modified) + ":" + c.getLong(size) + (generation >= 0 ? ":" + c.getLong(generation) : "");
                out.add(new Asset(volume + ":" + (video ? "video" : "image") + ":" + c.getLong(id), c.getString(name), created, c.getLong(size), sig, video));
            }
        } catch (RuntimeException e) {
            // A volume unmounted while it was read: the next run reads it again.
        }
    }

    private Uri uri(String key) throws FileNotFoundException {
        String[] parts = key.split(":");
        if (parts.length != 3) throw new FileNotFoundException(key);
        Uri uri = ContentUris.withAppendedId(collection(parts[0], "video".equals(parts[1])), Long.parseLong(parts[2]));
        // The original bytes, location included (else Android strips it from what we read).
        if (Build.VERSION.SDK_INT >= 29 && granted(context, Manifest.permission.ACCESS_MEDIA_LOCATION)) uri = MediaStore.setRequireOriginal(uri);
        return uri;
    }

    @Override
    public Source open(String key) throws IOException {
        Uri uri = uri(key);
        ParcelFileDescriptor probe;
        try { probe = resolver.openFileDescriptor(uri, "r"); }
        catch (SecurityException | IllegalArgumentException e) { throw new FileNotFoundException(key); }
        if (probe == null) throw new FileNotFoundException(key);
        long size = probe.getStatSize();
        probe.close();
        return new Source() {
            @Override public long size() { return size; }
            @Override public InputStream from(long offset) throws IOException {
                ParcelFileDescriptor fd = resolver.openFileDescriptor(uri, "r");
                if (fd == null) throw new FileNotFoundException(key);
                FileInputStream in = new ParcelFileDescriptor.AutoCloseInputStream(fd);
                in.getChannel().position(offset);
                return in;
            }
            @Override public void close() {}
        };
    }
}
