package io.tavya.app;

import android.Manifest;
import android.content.Context;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.util.Arrays;

/**
 * TavyaSms (wiki features/sms-codes): the console's switch for forwarding codes
 * texted to this phone (web/app.js `// ── Codes from your phone`).
 *
 *   status() → {available, permission, enabled, deviceId}
 *       available: this phone gets texts and this build may read them (a Play
 *       release has RECEIVE_SMS only once Google approved it: build.gradle tavyaSms)
 *   requestPermission() → {granted}
 *   enable({token, deviceId}) — the phone's sms token from POST /api/user/sms/devices
 *   disable()
 */
@CapacitorPlugin(name = "TavyaSms", permissions = {
    @Permission(alias = "sms", strings = { Manifest.permission.RECEIVE_SMS }),
})
public class TavyaSmsPlugin extends Plugin {

    static boolean available(Context context) {
        PackageManager packages = context.getPackageManager();
        if (!packages.hasSystemFeature(PackageManager.FEATURE_TELEPHONY_MESSAGING) && !packages.hasSystemFeature(PackageManager.FEATURE_TELEPHONY)) return false;
        try {
            PackageInfo info = packages.getPackageInfo(context.getPackageName(), PackageManager.GET_PERMISSIONS);
            return info.requestedPermissions != null && Arrays.asList(info.requestedPermissions).contains(Manifest.permission.RECEIVE_SMS);
        } catch (PackageManager.NameNotFoundException e) {
            return false;
        }
    }

    private JSObject status() {
        Context context = getContext();
        SmsForwarding.Settings settings = SmsForwarding.settings(context);
        boolean granted = getPermissionState("sms") == PermissionState.GRANTED;
        JSObject out = new JSObject();
        out.put("available", available(context));
        out.put("permission", granted ? "granted" : "prompt");
        out.put("enabled", settings != null && granted);
        out.put("deviceId", settings == null ? null : settings.deviceId);
        return out;
    }

    @PluginMethod
    public void status(PluginCall call) { call.resolve(status()); }

    @PluginMethod
    public void requestPermission(PluginCall call) {
        if (!available(getContext())) { call.reject("This phone or this version of the app can't read texts", "unavailable"); return; }
        if (getPermissionState("sms") == PermissionState.GRANTED) { answerPermission(call); return; }
        requestPermissionForAlias("sms", call, "permissionAnswered");
    }

    @PermissionCallback
    private void permissionAnswered(PluginCall call) { answerPermission(call); }

    private void answerPermission(PluginCall call) {
        JSObject out = new JSObject();
        out.put("granted", getPermissionState("sms") == PermissionState.GRANTED);
        call.resolve(out);
    }

    @PluginMethod
    public void enable(PluginCall call) {
        if (getPermissionState("sms") != PermissionState.GRANTED) { call.reject("Allow tavya to receive texts first", "permission"); return; }
        try {
            SmsForwarding.enable(getContext(), call.getString("token"), call.getString("deviceId"));
            call.resolve(status());
        } catch (IllegalArgumentException e) {
            call.reject(e.getMessage(), "invalid");
        }
    }

    @PluginMethod
    public void disable(PluginCall call) {
        SmsForwarding.disable(getContext());
        call.resolve(status());
    }
}
