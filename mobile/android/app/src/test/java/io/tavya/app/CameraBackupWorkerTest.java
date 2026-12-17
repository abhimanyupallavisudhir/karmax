package io.tavya.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertTrue;

import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import androidx.test.core.app.ApplicationProvider;
import androidx.work.Configuration;
import androidx.work.NetworkType;
import androidx.work.WorkInfo;
import androidx.work.WorkManager;
import androidx.work.testing.SynchronousExecutor;
import androidx.work.testing.WorkManagerTestInitHelper;
import io.tavya.app.backup.Settings;
import java.util.Arrays;
import java.util.List;
import org.junit.Before;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** What camera backup asks WorkManager for, and the permissions the app declares for it. */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class CameraBackupWorkerTest {

    private final Context context = ApplicationProvider.getApplicationContext();

    @Before
    public void workManager() {
        WorkManagerTestInitHelper.initializeTestWorkManager(context,
            new Configuration.Builder().setExecutor(new SynchronousExecutor()).build());
        CameraBackup.reset(context);
    }

    private List<WorkInfo> work(String name) throws Exception {
        return WorkManager.getInstance(context).getWorkInfosForUniqueWork(name).get();
    }

    private void turnOn(boolean wifiOnly) {
        Settings s = new Settings();
        s.enabled = true;
        s.projectId = "p1";
        s.organizationId = "o1";
        s.wifiOnly = wifiOnly;
        CameraBackup.save(context, s);
        CameraBackupWorker.schedule(context);
    }

    @Test
    public void onItWaitsForANewPhotoAndEverySixHoursOnWifiWithTheBatteryNotLow() throws Exception {
        turnOn(true);
        WorkInfo media = work(CameraBackupWorker.MEDIA).get(0);
        assertEquals(WorkInfo.State.ENQUEUED, media.getState());
        assertEquals(NetworkType.UNMETERED, media.getConstraints().getRequiredNetworkType());
        assertTrue(media.getConstraints().requiresBatteryNotLow());
        assertEquals(2, media.getConstraints().getContentUriTriggers().size());
        WorkInfo periodic = work(CameraBackupWorker.PERIODIC).get(0);
        assertEquals(NetworkType.UNMETERED, periodic.getConstraints().getRequiredNetworkType());
        assertEquals(6 * 3_600_000L, periodic.getPeriodicityInfo().getRepeatIntervalMillis());
    }

    @Test
    public void anyNetworkWhenWifiOnlyIsOff() throws Exception {
        turnOn(false);
        assertEquals(NetworkType.CONNECTED, work(CameraBackupWorker.PERIODIC).get(0).getConstraints().getRequiredNetworkType());
        CameraBackupWorker.runSoon(context, true);
        assertEquals(NetworkType.CONNECTED, work(CameraBackupWorker.NOW).get(0).getConstraints().getRequiredNetworkType());
    }

    @Test
    public void offItSchedulesNothing() throws Exception {
        turnOn(true);
        Settings s = CameraBackup.settings(context);
        s.enabled = false;
        CameraBackup.save(context, s);
        CameraBackupWorker.schedule(context);
        for (String name : new String[] { CameraBackupWorker.MEDIA, CameraBackupWorker.PERIODIC, CameraBackupWorker.NOW })
            for (WorkInfo info : work(name)) assertEquals(WorkInfo.State.CANCELLED, info.getState());
        CameraBackupWorker.runSoon(context, true);
        for (WorkInfo info : work(CameraBackupWorker.NOW)) assertEquals(WorkInfo.State.CANCELLED, info.getState());
    }

    @Test
    public void settingsStayOnThisDevice() {
        turnOn(true);
        assertEquals("p1", CameraBackup.settings(context).projectId);
        // In the no-backup folder: never in a backup, never on a new phone.
        assertTrue(CameraBackup.dir(context).getPath().startsWith(context.getNoBackupFilesDir().getPath()));
        CameraBackup.reset(context);
        assertEquals(null, CameraBackup.settings(context).projectId);
    }

    @Test
    public void declaresPhotoAccessAsEachAndroidNamesIt() throws Exception {
        PackageInfo info = context.getPackageManager().getPackageInfo(context.getPackageName(), PackageManager.GET_PERMISSIONS);
        List<String> requested = Arrays.asList(info.requestedPermissions);
        for (String p : new String[] { "android.permission.READ_MEDIA_IMAGES", "android.permission.READ_MEDIA_VIDEO",
                "android.permission.READ_MEDIA_VISUAL_USER_SELECTED", "android.permission.ACCESS_MEDIA_LOCATION",
                "android.permission.ACCESS_NETWORK_STATE" })
            assertTrue(p, requested.contains(p));
        // The old storage permission only up to Android 12 (maxSdkVersion 32): never asked for on newer phones.
        assertTrue(!requested.contains("android.permission.READ_EXTERNAL_STORAGE"));
        assertEquals("media34", TavyaCameraBackupPlugin.accessAlias());
    }
}
