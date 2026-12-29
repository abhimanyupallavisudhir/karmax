package io.tavya.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNotNull;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.app.Notification;
import android.app.NotificationManager;
import android.content.Context;
import android.content.Intent;
import android.service.notification.StatusBarNotification;
import androidx.test.core.app.ApplicationProvider;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** An ask's notification with its answers as buttons (#1852; src/collaboration/native-push.ts sends the data). */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class AskNotificationTest {

    private final Context context = ApplicationProvider.getApplicationContext();

    private static Map<String, String> ask() {
        Map<String, String> data = new HashMap<>();
        data.put("type", "ask");
        data.put("title", "Approve SSH key use for #12");
        data.put("body", "Deploy the site");
        data.put("url", "/acme/site/tasks/12/status?item=vreq_1");
        data.put("tag", "tavya:task_1");
        data.put("urgency", "critical");
        data.put("user", "u1");
        data.put("ask", "inbox_1");
        data.put("item", "credential:vreq_1");
        data.put("sound", "1");
        data.put("answers", "[{\"id\":\"allow\",\"label\":\"Allow\",\"primary\":true,\"unlock\":true},{\"id\":\"deny\",\"label\":\"Deny\",\"negative\":true}]");
        return data;
    }

    @Test
    public void readsTheServersAnswersBestFirstAsManyAsFit() {
        List<AskNotification.Answer> answers = AskNotification.answers(ask().get("answers"), false);
        assertEquals(2, answers.size());
        assertEquals("allow", answers.get(0).id);
        assertTrue(answers.get(0).unlock);
        assertEquals("Deny", answers.get(1).label);
        assertFalse(answers.get(1).unlock);
        String four = "[{\"id\":\"a\",\"label\":\"A\"},{\"id\":\"b\",\"label\":\"B\"},{\"id\":\"c\",\"label\":\"C\"},{\"id\":\"d\",\"label\":\"D\"}]";
        assertEquals(3, AskNotification.answers(four, false).size());
        // A quick question's options: all of them or none.
        assertTrue(AskNotification.answers(four, true).isEmpty());
        assertTrue(AskNotification.answers("not json", false).isEmpty());
        assertTrue(AskNotification.answers(null, false).isEmpty());
    }

    @Test
    public void onlyAnAskWithWordsAndItsRowIsDrawn() {
        assertTrue(AskNotification.isAsk(ask()));
        Map<String, String> refresh = new HashMap<>();
        refresh.put("type", "refresh");
        assertFalse(AskNotification.isAsk(refresh));
    }

    @Test
    public void aButtonOpensTheAppWithItsAnswerForTheConsoleToGive() {
        Intent press = AskNotification.intent(context, "m1", ask(), "deny");
        assertEquals(MainActivity.class.getName(), press.getComponent().getClassName());
        // What makes Capacitor's push plugin hand it to the console as pushNotificationActionPerformed.
        assertEquals("m1", press.getStringExtra(AskNotification.MESSAGE_ID));
        assertEquals("deny", press.getStringExtra(AskNotification.ANSWER));
        assertEquals("inbox_1", press.getStringExtra("ask"));
        assertEquals("credential:vreq_1", press.getStringExtra("item"));
        assertEquals("u1", press.getStringExtra("user"));
        assertNull(AskNotification.intent(context, "m1", ask(), null).getStringExtra(AskNotification.ANSWER));
    }

    @Test
    public void showsItInItsTasksPlaceWithItsButtonsAGrantAskingToUnlock() {
        AskNotification.show(context, "m1", ask());
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        StatusBarNotification[] shown = manager.getActiveNotifications();
        assertEquals(1, shown.length);
        assertEquals("tavya:task_1", shown[0].getTag());
        Notification notification = shown[0].getNotification();
        assertNotNull(notification.actions);
        assertEquals(2, notification.actions.length);
        assertEquals("Allow", notification.actions[0].title.toString());
        assertTrue(notification.actions[0].isAuthenticationRequired());
        assertFalse(notification.actions[1].isAuthenticationRequired());
        assertEquals(AskNotification.CHANNEL, notification.getChannelId());
    }
}
