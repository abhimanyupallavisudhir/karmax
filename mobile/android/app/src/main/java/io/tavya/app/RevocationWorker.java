package io.tavya.app;

import android.content.Context;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;

/** Ends removed accounts' sign-ins on tavya (PendingRevocations) once there is a connection, with backoff, the app closed too. */
public final class RevocationWorker extends Worker {

    static final String WORK = "tavya-revocations";

    public RevocationWorker(@NonNull Context context, @NonNull WorkerParameters params) { super(context, params); }

    /** Try now (if online), and again until none is left. */
    static void enqueue(Context context) {
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(RevocationWorker.class)
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build();
        // Another entry added while a run is under way gets a run of its own after it.
        WorkManager.getInstance(context).enqueueUniqueWork(WORK, ExistingWorkPolicy.APPEND_OR_REPLACE, request);
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        return PendingRevocations.of(context).flush(PendingRevocations.http(AppConfig.serverUrl(context))) ? Result.success() : Result.retry();
    }
}
