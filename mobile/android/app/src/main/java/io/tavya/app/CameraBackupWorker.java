package io.tavya.app;

import android.content.Context;
import android.provider.MediaStore;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingPeriodicWorkPolicy;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.PeriodicWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import io.tavya.app.backup.Settings;
import io.tavya.app.backup.Status;
import java.util.concurrent.TimeUnit;

/**
 * Camera backup in the background (wiki features/project-files § Camera
 * backup), through WorkManager, so it runs with the app closed and survives
 * reboots. Constraints: an unmetered network when Wi-Fi only (else any), and
 * the battery not low. Started:
 *  - when MediaStore changes (a photo taken), by a content-URI trigger that
 *    re-arms itself (this works with the app closed);
 *  - every 6 hours, as a safety net;
 *  - at once when the console asks (turned on, the app opened, Try now);
 *  - at the time a stop is to be looked at again (storage full, lost access).
 * A run lasts at most 9 minutes (WorkManager's limit is 10); what is left is
 * a continuation chained after it. No foreground service and no notification.
 */
public final class CameraBackupWorker extends Worker {

    static final String NOW = "tavya-camera-backup-now";
    static final String MEDIA = "tavya-camera-backup-media";
    static final String PERIODIC = "tavya-camera-backup-periodic";
    static final String LATER = "tavya-camera-backup-later";
    static final long RUN_MS = 9 * 60_000L;

    public CameraBackupWorker(@NonNull Context context, @NonNull WorkerParameters params) { super(context, params); }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        boolean media = getInputData().getBoolean("media", false);
        if (media) armMediaTrigger(context, ExistingWorkPolicy.APPEND_OR_REPLACE);
        Status status;
        try {
            status = CameraBackup.run(context, System.currentTimeMillis() + RUN_MS, getInputData().getBoolean("manual", false));
        } catch (Exception e) {
            return Result.retry();
        }
        switch (status.state) {
            case "uploading":
                // Out of time with more to send: go on right after this run.
                enqueue(context, NOW, ExistingWorkPolicy.APPEND_OR_REPLACE, false, 0);
                return Result.success();
            case "waiting":
                // No connection after a few tries ("offline"): WorkManager's backoff; Wi-Fi: its constraint will start it.
                return "offline".equals(status.reason) ? Result.retry() : Result.success();
            case "stopped":
                if (status.next > 0) enqueue(context, LATER, ExistingWorkPolicy.REPLACE, false, Math.max(0, status.next - System.currentTimeMillis()));
                return Result.success();
            default:
                return Result.success();
        }
    }

    @Override
    public void onStopped() {
        // Its constraints no longer hold (Wi-Fi gone, battery low) or the system needs the time back.
        CameraBackup.cancel();
    }

    static Constraints constraints(Settings settings) {
        return new Constraints.Builder()
            .setRequiredNetworkType(settings.wifiOnly ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .setRequiresBatteryNotLow(true)
            .build();
    }

    /** Everything camera backup schedules, for its current settings (or nothing when it is off). */
    static void schedule(Context context) {
        Settings settings = CameraBackup.settings(context);
        if (!settings.enabled) { cancel(context); return; }
        WorkManager work = WorkManager.getInstance(context);
        work.enqueueUniquePeriodicWork(PERIODIC, ExistingPeriodicWorkPolicy.UPDATE,
            new PeriodicWorkRequest.Builder(CameraBackupWorker.class, 6, TimeUnit.HOURS).setConstraints(constraints(settings)).build());
        armMediaTrigger(context, ExistingWorkPolicy.REPLACE);
    }

    /** Runs as soon as its constraints allow (`manual`: the person asked; a stop is looked at now). */
    static void runSoon(Context context, boolean manual) {
        if (!CameraBackup.settings(context).enabled) return;
        enqueue(context, NOW, manual ? ExistingWorkPolicy.APPEND_OR_REPLACE : ExistingWorkPolicy.KEEP, manual, 0);
    }

    static void cancel(Context context) {
        WorkManager work = WorkManager.getInstance(context);
        for (String name : new String[] { NOW, MEDIA, PERIODIC, LATER }) work.cancelUniqueWork(name);
    }

    private static void enqueue(Context context, String name, ExistingWorkPolicy policy, boolean manual, long delayMs) {
        Settings settings = CameraBackup.settings(context);
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(CameraBackupWorker.class)
            .setConstraints(constraints(settings))
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 1, TimeUnit.MINUTES)
            .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
            .setInputData(new Data.Builder().putBoolean("manual", manual).build())
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(name, policy, request);
    }

    /** A run when MediaStore changes (photos or videos, any volume), even with the app closed. */
    private static void armMediaTrigger(Context context, ExistingWorkPolicy policy) {
        Settings settings = CameraBackup.settings(context);
        if (!settings.enabled) return;
        Constraints constraints = new Constraints.Builder()
            .setRequiredNetworkType(settings.wifiOnly ? NetworkType.UNMETERED : NetworkType.CONNECTED)
            .setRequiresBatteryNotLow(true)
            .addContentUriTrigger(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, true)
            .addContentUriTrigger(MediaStore.Video.Media.EXTERNAL_CONTENT_URI, true)
            .setTriggerContentUpdateDelay(10, TimeUnit.SECONDS)
            .setTriggerContentMaxDelay(2, TimeUnit.MINUTES)
            .build();
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(CameraBackupWorker.class)
            .setConstraints(constraints)
            .setInputData(new Data.Builder().putBoolean("media", true).build())
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(MEDIA, policy, request);
    }
}
