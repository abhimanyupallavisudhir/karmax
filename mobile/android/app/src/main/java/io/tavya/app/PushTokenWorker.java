package io.tavya.app;

import android.content.Context;
import android.content.SharedPreferences;
import androidx.annotation.NonNull;
import androidx.work.BackoffPolicy;
import androidx.work.Constraints;
import androidx.work.Data;
import androidx.work.ExistingWorkPolicy;
import androidx.work.NetworkType;
import androidx.work.OneTimeWorkRequest;
import androidx.work.WorkManager;
import androidx.work.Worker;
import androidx.work.WorkerParameters;
import java.util.concurrent.TimeUnit;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * A new FCM token for every account signed in here (PushRotation), through
 * WorkManager: it waits for a connection and retries with backoff, with the app
 * closed too. The newest token replaces a run still waiting.
 */
public final class PushTokenWorker extends Worker {

    static final String WORK = "tavya-push-token";
    private static final String PREFS = "tavya-push-rotation";

    public PushTokenWorker(@NonNull Context context, @NonNull WorkerParameters params) { super(context, params); }

    /** FCM handed the app `token` (a rotation, or the one it has at start). */
    static void enqueue(Context context, String token) {
        if (token == null || token.isEmpty()) return;
        OneTimeWorkRequest request = new OneTimeWorkRequest.Builder(PushTokenWorker.class)
            .setInputData(new Data.Builder().putString("token", token).build())
            .setConstraints(new Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
            .build();
        WorkManager.getInstance(context).enqueueUniqueWork(WORK, ExistingWorkPolicy.REPLACE, request);
    }

    /** An account removed here: what was sent for its slot is forgotten. */
    static void forget(Context context, String slot) {
        prefs(context).edit().remove("sent:" + slot).apply();
    }

    @NonNull
    @Override
    public Result doWork() {
        Context context = getApplicationContext();
        String token = getInputData().getString("token");
        if (token == null || token.isEmpty()) return Result.success();
        SharedPreferences prefs = prefs(context);
        boolean done = PushRotation.run(token, Accounts.of(context).signedInSlots(), new PushRotation.Sent() {
            @Override public String last(String slot) { return prefs.getString("sent:" + slot, null); }
            @Override public void record(String slot, String value) { prefs.edit().putString("sent:" + slot, value).apply(); }
        }, (slot, value) -> {
            try {
                TavyaServer.forSlot(context, slot).post("/api/user/push-subscriptions",
                    new JSONObject().put("kind", "fcm").put("platform", "android").put("token", value).put("rotated", true)
                        // This app draws an ask's answers as its notification's buttons (AskNotification).
                        .put("answers", true));
            } catch (JSONException e) {
                throw new IllegalStateException(e);
            }
        });
        return done ? Result.success() : Result.retry();
    }

    private static SharedPreferences prefs(Context context) {
        return context.getApplicationContext().getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    }
}
