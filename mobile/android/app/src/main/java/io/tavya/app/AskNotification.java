package io.tavya.app;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;
import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.core.content.ContextCompat;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

/**
 * An ask's notification with its one-tap answers as buttons (#1852, wiki features/push-and-voice § Answers in a
 * notification). The server sends it as a data message (src/collaboration/native-push.ts fcmRequestBody, `type: ask`)
 * only to an app that says it draws them (PushTokenWorker, the console's registration: `answers: true`), because a
 * notification message cannot carry buttons and an older app shows no data message at all.
 *
 * A button opens the app (MainActivity) with the answer in its intent: Capacitor's push plugin hands it to the
 * console as `pushNotificationActionPerformed` (`data.answer`), and the console, the person's own browser session
 * (only it decides, #1816), gives the answer. A button that grants something (money, an identity, access, landing
 * work: `unlock`) asks to unlock the phone first (Android 12+; before that, opening the app on a locked phone does).
 */
final class AskNotification {

    /** FCM's own default channel: the notifications FCM shows itself and these share the person's settings. */
    static final String CHANNEL = "fcm_fallback_notification_channel";
    /** The extra naming the answer a button gives (the console reads `data.answer`). */
    static final String ANSWER = "answer";
    /** What makes Capacitor's push plugin report the intent (PushNotificationsPlugin.handleOnNewIntent). */
    static final String MESSAGE_ID = "google.message_id";
    /** The most buttons Android shows. */
    static final int MAX_BUTTONS = 3;
    private static final int MAX_LABEL = 40;

    /** One button: the answer's id and words, and whether a press needs the phone unlocked. */
    static final class Answer {
        final String id;
        final String label;
        final boolean unlock;
        final boolean negative;

        Answer(String id, String label, boolean unlock, boolean negative) {
            this.id = id;
            this.label = label;
            this.unlock = unlock;
            this.negative = negative;
        }
    }

    private AskNotification() {}

    /** Whether a data message is an ask to draw (`type: ask`, with something to say). */
    static boolean isAsk(Map<String, String> data) {
        return "ask".equals(data.get("type")) && notEmpty(data.get("title")) && notEmpty(data.get("ask"));
    }

    /** Its buttons: the server's answers, best first, as many as Android shows; a quick question's (`whole`) all or none. */
    static List<Answer> answers(@Nullable String json, boolean whole) {
        List<Answer> out = new ArrayList<>();
        if (json == null) return out;
        try {
            JSONArray list = new JSONArray(json);
            for (int i = 0; i < list.length(); i++) {
                JSONObject answer = list.optJSONObject(i);
                if (answer == null) continue;
                String id = answer.optString("id", "");
                String label = answer.optString("label", "");
                if (id.isEmpty() || label.isEmpty() || label.length() > MAX_LABEL) continue;
                out.add(new Answer(id, label, answer.optBoolean("unlock", false), answer.optBoolean("negative", false)));
            }
        } catch (JSONException e) {
            return Collections.emptyList();
        }
        if (whole && out.size() > MAX_BUTTONS) return Collections.emptyList();
        return out.size() > MAX_BUTTONS ? out.subList(0, MAX_BUTTONS) : out;
    }

    /** What opens the app for this ask: its data (url, user, ask, item, tag) as extras, and the answer a button gives. */
    static Intent intent(Context context, @Nullable String messageId, Map<String, String> data, @Nullable String answer) {
        Intent intent = new Intent(context, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        intent.putExtra(MESSAGE_ID, messageId != null ? messageId : "ask");
        for (String key : new String[] { "url", "user", "ask", "item", "tag" }) {
            String value = data.get(key);
            if (value != null) intent.putExtra(key, value);
        }
        if (answer != null) intent.putExtra(ANSWER, answer);
        return intent;
    }

    /** Show it, in its task's place (the tag: one notification per task). */
    static void show(Context context, @Nullable String messageId, Map<String, String> data) {
        NotificationManager manager = ContextCompat.getSystemService(context, NotificationManager.class);
        if (manager == null) return;
        if (Build.VERSION.SDK_INT >= 26 && manager.getNotificationChannel(CHANNEL) == null) {
            int label = context.getResources().getIdentifier("fcm_fallback_notification_channel_label", "string", context.getPackageName());
            manager.createNotificationChannel(new NotificationChannel(CHANNEL, label != 0 ? context.getString(label) : "Miscellaneous",
                NotificationManager.IMPORTANCE_DEFAULT));
        }
        String tag = data.get("tag");
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE;
        int base = (tag != null ? tag : "ask").hashCode() * 8;
        String urgency = data.get("urgency");
        boolean loud = "high".equals(urgency) || "critical".equals(urgency);
        NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_stat_tavya)
            .setColor(ContextCompat.getColor(context, R.color.tavya_notification))
            .setContentTitle(data.get("title"))
            .setContentText(data.get("body"))
            .setStyle(picture(data.get("image"), data.get("body")))
            .setAutoCancel(true)
            .setPriority(loud ? NotificationCompat.PRIORITY_HIGH : NotificationCompat.PRIORITY_DEFAULT)
            .setCategory(NotificationCompat.CATEGORY_REMINDER)
            .setContentIntent(PendingIntent.getActivity(context, base, intent(context, messageId, data, null), flags));
        if ("1".equals(data.get("sound"))) builder.setDefaults(NotificationCompat.DEFAULT_SOUND);
        else builder.setSilent(true);
        List<Answer> answers = answers(data.get("answers"), "1".equals(data.get("whole")));
        for (int i = 0; i < answers.size(); i++) {
            Answer answer = answers.get(i);
            PendingIntent press = PendingIntent.getActivity(context, base + 1 + i, intent(context, messageId, data, answer.id), flags);
            builder.addAction(new NotificationCompat.Action.Builder(0, answer.label, press)
                .setAuthenticationRequired(answer.unlock)
                .setShowsUserInterface(true)
                .build());
        }
        manager.notify(tag, 0, builder.build());
    }

    /** The question's picture (a signed https URL), shown expanded as FCM shows one; else its whole text. FCM's own
     *  background thread runs this, with seconds to spare: a picture that does not come in five is left out. */
    private static NotificationCompat.Style picture(@Nullable String image, @Nullable String body) {
        if (image != null && image.startsWith("https://")) {
            try {
                java.net.HttpURLConnection connection = (java.net.HttpURLConnection) new java.net.URL(image).openConnection();
                connection.setConnectTimeout(5_000);
                connection.setReadTimeout(5_000);
                try (java.io.InputStream in = connection.getInputStream()) {
                    android.graphics.Bitmap bitmap = android.graphics.BitmapFactory.decodeStream(in);
                    if (bitmap != null) return new NotificationCompat.BigPictureStyle().bigPicture(bitmap).setSummaryText(body);
                } finally {
                    connection.disconnect();
                }
            } catch (java.io.IOException | RuntimeException e) {
                // Without its picture: the text.
            }
        }
        return new NotificationCompat.BigTextStyle().bigText(body);
    }

    private static boolean notEmpty(@Nullable String value) {
        return value != null && !value.isEmpty();
    }
}
