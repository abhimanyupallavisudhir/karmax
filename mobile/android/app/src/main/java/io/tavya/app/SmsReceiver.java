package io.tavya.app;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.provider.Telephony;
import android.telephony.SmsMessage;
import java.util.LinkedHashMap;
import java.util.Map;

/**
 * An incoming text (wiki features/sms-codes): while forwarding is on, one that may
 * hold a code goes to tavya (SmsForwarding). Disabled in the manifest, so Android
 * does not wake the app for texts until the person switches forwarding on. It only
 * reads: the text still reaches the person's Messages app as always.
 */
public class SmsReceiver extends BroadcastReceiver {

    @Override
    public void onReceive(Context context, Intent intent) {
        if (!Telephony.Sms.Intents.SMS_RECEIVED_ACTION.equals(intent.getAction())) return;
        SmsMessage[] parts = Telephony.Sms.Intents.getMessagesFromIntent(intent);
        if (parts == null || parts.length == 0) return;
        // A long text arrives in parts: one text per sender.
        Map<String, StringBuilder> texts = new LinkedHashMap<>();
        for (SmsMessage part : parts) {
            if (part == null) continue;
            String from = part.getDisplayOriginatingAddress();
            texts.computeIfAbsent(from == null ? "" : from, key -> new StringBuilder()).append(part.getDisplayMessageBody());
        }
        Context app = context.getApplicationContext();
        PendingResult pending = goAsync();
        new Thread(() -> {
            try {
                SmsForwarding.Settings settings = SmsForwarding.settings(app);
                String url = SmsForwarding.url(app);
                for (Map.Entry<String, StringBuilder> text : texts.entrySet())
                    SmsForwarding.forward(settings, url, text.getKey(), text.getValue().toString(), SmsForwarding.HTTP, () -> SmsForwarding.disable(app));
            } finally {
                pending.finish();
            }
        }, "tavya-sms").start();
    }
}
