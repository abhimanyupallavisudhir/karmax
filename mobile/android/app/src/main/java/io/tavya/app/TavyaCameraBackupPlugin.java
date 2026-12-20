package io.tavya.app;

import android.content.Context;
import android.content.Intent;
import android.database.ContentObserver;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.MediaStore;
import android.provider.Settings;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import android.Manifest;
import io.tavya.app.backup.Access;
import io.tavya.app.backup.Status;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import org.json.JSONException;

/**
 * TavyaCameraBackup (wiki features/project-files § Camera backup): the
 * console's handle on camera backup. The same JS interface as the iOS plugin:
 *
 *   state() → {enabled, projectId, projectName, organizationId, owner, wifiOnly,
 *              videos, since, access, photos, running, status}
 *   configure({enabled?, projectId?, projectName?, organizationId?, owner?,
 *              wifiOnly?, videos?, since?}) → state   (remembered on this device only)
 *   requestAccess() → state   (asks for photos and videos; Android 14 may answer "limited")
 *   chooseMore() → state      (limited access: ask again so the person can add photos)
 *   runNow() → state          (a run now; a stop is looked at at once)
 *   reset() → state           (forget this device's settings and record: another person signed in)
 *   openSettings()            (the app's page in the phone's Settings)
 *   event 'state' → state     (each change of the status line)
 *
 * The runs themselves are CameraBackup's, in WorkManager (CameraBackupWorker),
 * whether or not the app is open; while it is, a MediaStore observer starts
 * one soon after a photo is taken.
 */
@CapacitorPlugin(name = "TavyaCameraBackup", permissions = {
    // Photos and videos, as each Android version names them (one alias is asked: accessAlias()).
    @Permission(alias = "media34", strings = { Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO,
        Manifest.permission.READ_MEDIA_VISUAL_USER_SELECTED, Manifest.permission.ACCESS_MEDIA_LOCATION }),
    @Permission(alias = "media33", strings = { Manifest.permission.READ_MEDIA_IMAGES, Manifest.permission.READ_MEDIA_VIDEO,
        Manifest.permission.ACCESS_MEDIA_LOCATION }),
    @Permission(alias = "storage29", strings = { Manifest.permission.READ_EXTERNAL_STORAGE, Manifest.permission.ACCESS_MEDIA_LOCATION }),
    @Permission(alias = "storage", strings = { Manifest.permission.READ_EXTERNAL_STORAGE }),
})
public class TavyaCameraBackupPlugin extends Plugin {

    private final ExecutorService work = Executors.newSingleThreadExecutor();
    private final Handler main = new Handler(Looper.getMainLooper());
    private CameraBackup.Listener listener;
    private ContentObserver observer;

    @Override
    public void load() {
        listener = status -> notifyListeners("state", stateOf(getContext(), status), true);
        CameraBackup.listen(listener);
        observer = new ContentObserver(main) {
            @Override public void onChange(boolean selfChange, Uri uri) { CameraBackupWorker.runSoon(getContext(), false); }
        };
        getContext().getContentResolver().registerContentObserver(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true, observer);
        getContext().getContentResolver().registerContentObserver(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true, observer);
        // Opening the app is a moment to back up (and to re-arm the schedule after an update).
        if (CameraBackup.settings(getContext()).enabled) {
            CameraBackupWorker.schedule(getContext());
            CameraBackupWorker.runSoon(getContext(), false);
        }
    }

    @Override
    protected void handleOnResume() {
        if (CameraBackup.settings(getContext()).enabled) CameraBackupWorker.runSoon(getContext(), false);
    }

    @Override
    protected void handleOnDestroy() {
        if (listener != null) CameraBackup.unlisten(listener);
        if (observer != null) getContext().getContentResolver().unregisterContentObserver(observer);
    }

    /**
     * The backup belongs to another account here (wiki features/apps-multi-account):
     * this account's console sees it off, can't change or reset it, and can turn
     * on its own once the owner's is off.
     */
    static boolean othersBackup(Context context) {
        return !CameraBackup.ownerSlot(context).equals(Accounts.front(context));
    }

    static JSObject stateOf(Context context, Status status) {
        io.tavya.app.backup.Settings s = CameraBackup.settings(context);
        if (othersBackup(context)) {
            s = new io.tavya.app.backup.Settings();
            Status off = new Status();
            off.state = "off";
            status = off;
        }
        JSObject out = new JSObject();
        out.put("enabled", s.enabled);
        out.put("projectId", s.projectId);
        out.put("projectName", s.projectName);
        out.put("organizationId", s.organizationId);
        out.put("owner", s.owner);
        out.put("wifiOnly", s.wifiOnly);
        out.put("videos", s.videos);
        out.put("since", s.since);
        out.put("cameraOnly", s.cameraOnly);
        // This phone's photos live in folders: the console offers "Camera only" (iOS has no folders).
        out.put("folders", true);
        out.put("access", MediaStoreLibrary.access(context).id);
        out.put("running", !othersBackup(context) && CameraBackup.running());
        try { out.put("status", new JSObject(status.toJson())); } catch (JSONException e) { out.put("status", new JSObject()); }
        return out;
    }

    private void answer(PluginCall call, boolean count) {
        Context context = getContext();
        work.execute(() -> {
            JSObject state = stateOf(context, CameraBackup.status(context));
            Access access = MediaStoreLibrary.access(context);
            if (count && (access == Access.GRANTED || access == Access.LIMITED)) state.put("photos", new MediaStoreLibrary(context).count());
            call.resolve(state);
        });
    }

    @PluginMethod
    public void state(PluginCall call) { answer(call, call.getBoolean("count", false)); }

    @PluginMethod
    public void configure(PluginCall call) {
        Context context = getContext();
        io.tavya.app.backup.Settings s = CameraBackup.settings(context);
        if (othersBackup(context)) {
            if (s.enabled) { call.reject("Camera backup is on for another account here. Turn it off there first.", "conflict"); return; }
            // Off: this account's from now on (the other's records of what it sent stay, per project).
            CameraBackup.setOwnerSlot(context, Accounts.front(context));
            s.owner = null;
            s.grant = CameraBackup.currentGrant(context);
        }
        String before = s.projectId;
        if (call.hasOption("enabled")) s.enabled = Boolean.TRUE.equals(call.getBoolean("enabled"));
        if (call.hasOption("projectId")) s.projectId = call.getString("projectId");
        if (call.hasOption("projectName")) s.projectName = call.getString("projectName");
        if (call.hasOption("organizationId")) s.organizationId = call.getString("organizationId");
        if (call.hasOption("owner")) s.owner = call.getString("owner");
        if (call.hasOption("wifiOnly")) s.wifiOnly = Boolean.TRUE.equals(call.getBoolean("wifiOnly"));
        if (call.hasOption("videos")) s.videos = Boolean.TRUE.equals(call.getBoolean("videos"));
        if (call.hasOption("since")) { Long since = call.getLong("since"); s.since = since == null ? 0 : since; }
        if (call.hasOption("cameraOnly")) s.cameraOnly = !Boolean.FALSE.equals(call.getBoolean("cameraOnly"));
        // Whose backup this is: the sign-in it was set up (or confirmed) under; a run under another one stops.
        if (call.hasOption("owner")) s.grant = CameraBackup.currentGrant(context);
        CameraBackup.save(context, s);
        CameraBackupWorker.schedule(context);
        if (s.enabled) CameraBackupWorker.runSoon(context, before == null || !before.equals(s.projectId));
        answer(call, false);
    }

    static String accessAlias() {
        if (Build.VERSION.SDK_INT >= 34) return "media34";
        if (Build.VERSION.SDK_INT >= 33) return "media33";
        if (Build.VERSION.SDK_INT >= 29) return "storage29";
        return "storage";
    }

    @PluginMethod
    public void requestAccess(PluginCall call) {
        if (MediaStoreLibrary.access(getContext()) == Access.GRANTED) { answer(call, true); return; }
        getContext().getSharedPreferences("tavya-camera-backup", Context.MODE_PRIVATE).edit().putBoolean("asked", true).apply();
        requestPermissionForAlias(accessAlias(), call, "accessDone");
    }

    /** Limited access (Android 14): asking again lets the person choose more photos (or allow all). */
    @PluginMethod
    public void chooseMore(PluginCall call) { requestPermissionForAlias(accessAlias(), call, "accessDone"); }

    @PermissionCallback
    private void accessDone(PluginCall call) {
        if (CameraBackup.settings(getContext()).enabled) CameraBackupWorker.runSoon(getContext(), true);
        answer(call, true);
    }

    @PluginMethod
    public void runNow(PluginCall call) {
        CameraBackupWorker.runSoon(getContext(), true);
        answer(call, false);
    }

    @PluginMethod
    public void reset(PluginCall call) {
        if (!othersBackup(getContext())) CameraBackup.reset(getContext());
        answer(call, false);
    }

    @PluginMethod
    public void openSettings(PluginCall call) {
        Intent intent = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.fromParts("package", getContext().getPackageName(), null));
        intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        getContext().startActivity(intent);
        call.resolve();
    }
}
