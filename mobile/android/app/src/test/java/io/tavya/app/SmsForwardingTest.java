package io.tavya.app;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertNull;
import static org.junit.Assert.assertTrue;

import android.Manifest;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ActivityInfo;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.ResolveInfo;
import androidx.test.core.app.ApplicationProvider;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;
import org.json.JSONObject;
import org.junit.Test;
import org.junit.runner.RunWith;
import org.robolectric.RobolectricTestRunner;
import org.robolectric.annotation.Config;

/** Codes texted to this phone reach the person's tasks, and nothing else leaves it (wiki features/sms-codes). */
@RunWith(RobolectricTestRunner.class)
@Config(sdk = 35)
public class SmsForwardingTest {

    private final Context context = ApplicationProvider.getApplicationContext();
    private final SmsForwarding.Settings on = new SmsForwarding.Settings("tvs_abcdefghijklmnopqrstuvwxyz012345", "dev1");
    private final List<String> posted = new ArrayList<>();
    private int status = 204;
    private boolean offline = false;
    private int forgotten = 0;

    private final SmsForwarding.Sender sender = (url, token, json) -> {
        if (offline) throw new IOException("offline");
        posted.add(url + " " + token + " " + json);
        return status;
    };

    private SmsForwarding.Outcome forward(SmsForwarding.Settings settings, String from, String text) {
        return SmsForwarding.forward(settings, "https://tavya.io/api/sms", from, text, sender, () -> forgotten++);
    }

    @Test
    public void onlyTextsThatMayHoldACodeLeaveThePhone() {
        for (String text : new String[] {
            "Your Vercel verification code is 448210",
            "G-123456 is your Google verification code.",
            "123 456 is your Instagram code. Don't share it.",
            "Dein Bestätigungscode lautet 123456",
            "Tu código de verificación es 4821",
            "Your login code: X7K2Q9",
            "Your Example code is 482910.\n\n@example.com #482910",
            "Ваш код подтверждения: 5531",
        }) assertTrue(text, SmsForwarding.worthSending(text));
        for (String text : new String[] {
            "Running late, see you at 7:30",
            "Your balance is 2,481.20 USD",
            "Mum: call me back when you can",
            "Your parcel 448210 is out for delivery",
            "Use promo code to save",
            "Barcode 448210 scanned",
            "",
            null,
        }) assertFalse(String.valueOf(text), SmsForwarding.worthSending(text));
        // Android's regex (ICU) throws on these flags when the class loads: the app crashed opening Profile → Agents.
        int androidRefuses = java.util.regex.Pattern.UNICODE_CHARACTER_CLASS | java.util.regex.Pattern.CANON_EQ;
        assertEquals(0, SmsForwarding.CODE_WORDS.flags() & androidRefuses);
        // What tavya would refuse anyway (too long for a code text) is not sent.
        assertFalse(SmsForwarding.worthSending("Your code is 123456. " + "x".repeat(SmsForwarding.TEXT_MAX)));
    }

    @Test
    public void aCodeTextGoesToTavyaWithItsSenderAndTheTokenAlone() throws Exception {
        assertEquals(SmsForwarding.Outcome.SENT, forward(on, "Vercel", "Your Vercel verification code is 448210"));
        assertEquals(1, posted.size());
        String[] parts = posted.get(0).split(" ", 3);
        assertEquals("https://tavya.io/api/sms", parts[0]);
        assertEquals(on.token, parts[1]);
        JSONObject body = new JSONObject(parts[2]);
        assertEquals("Your Vercel verification code is 448210", body.getString("text"));
        assertEquals("Vercel", body.getString("from"));
    }

    @Test
    public void offNothingIsSent_andOtherTextsNeverAre() {
        assertEquals(SmsForwarding.Outcome.NOT_SENT, forward(null, "Vercel", "Your Vercel verification code is 448210"));
        assertEquals(SmsForwarding.Outcome.NOT_SENT, forward(on, "+441234567890", "Running late, see you at 7:30"));
        assertTrue(posted.isEmpty());
    }

    @Test
    public void removedFromThePersonsPhonesItTurnsItselfOff_offlineItJustFails() {
        status = 401;
        assertEquals(SmsForwarding.Outcome.FORGOTTEN, forward(on, "Vercel", "Your code is 448210"));
        assertEquals(1, forgotten);
        status = 429;
        assertEquals(SmsForwarding.Outcome.FAILED, forward(on, "Vercel", "Your code is 448210"));
        offline = true;
        assertEquals(SmsForwarding.Outcome.FAILED, forward(on, "Vercel", "Your code is 448210"));
        assertEquals(1, forgotten);
    }

    @Test
    public void onlyAPhonesSmsTokenIsKept() {
        assertTrue(SmsForwarding.validToken(on.token));
        assertFalse(SmsForwarding.validToken("tvr_abcdefghijklmnopqrstuvwxyz012345"));
        assertFalse(SmsForwarding.validToken("tvs_short"));
        assertNull(SmsForwarding.unseal(null));
        assertNull(SmsForwarding.unseal("not sealed"));
    }

    @Test
    public void theReceiverSleepsUntilSwitchedOn_andOnlyTheSystemMaySendItTexts() throws Exception {
        PackageManager packages = context.getPackageManager();
        ComponentName receiver = new ComponentName(context, SmsReceiver.class);
        ActivityInfo info = packages.getReceiverInfo(receiver, PackageManager.MATCH_DISABLED_COMPONENTS);
        assertFalse(info.enabled);
        assertEquals("android.permission.BROADCAST_SMS", info.permission);
        assertTrue(texts().isEmpty());
        SmsForwarding.receiver(context, true);
        assertEquals(List.of(SmsReceiver.class.getName()), texts());
        SmsForwarding.receiver(context, false);
        assertTrue(texts().isEmpty());
        // This (debug) build asks for RECEIVE_SMS; a release build leaves it out unless built with -PtavyaSms=true.
        PackageInfo app = packages.getPackageInfo(context.getPackageName(), PackageManager.GET_PERMISSIONS);
        assertTrue(Arrays.asList(app.requestedPermissions).contains(Manifest.permission.RECEIVE_SMS));
    }

    private List<String> texts() {
        List<String> names = new ArrayList<>();
        Intent intent = new Intent("android.provider.Telephony.SMS_RECEIVED").setPackage(context.getPackageName());
        for (ResolveInfo info : context.getPackageManager().queryBroadcastReceivers(intent, 0)) names.add(info.activityInfo.name);
        return names;
    }
}
