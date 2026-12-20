package io.tavya.app;

import android.webkit.CookieManager;
import android.webkit.WebStorage;
import android.webkit.WebView;
import androidx.webkit.Profile;
import androidx.webkit.ProfileStore;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

/**
 * Each account's browser storage (wiki features/apps-multi-account): a WebView
 * profile of its own (androidx.webkit, MULTI_PROFILE: cookies, local storage,
 * IndexedDB, caches and service workers apart). Slot `default` is the WebView's
 * default profile, the one the one-account app always used. ProfileStore is
 * UI-thread only, so are these (but supported()).
 */
final class Profiles {

    static final String ADD_HINT = "Update Android System WebView to add accounts";

    private Profiles() {}

    /** Whether this phone's WebView can keep more than one account's storage. */
    static boolean supported() {
        try { return WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE); }
        catch (RuntimeException e) { return false; } // no WebView installed at all
    }

    static String name(String slot) { return "tavya-" + slot; }

    private static boolean isDefault(String slot) { return slot == null || Accounts.DEFAULT.equals(slot); }

    /** Before the WebView is used at all: it keeps `slot`'s storage. */
    static void attach(WebView webView, String slot) {
        if (isDefault(slot) || webView == null) return;
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) WebViewCompat.setProfile(webView, name(slot));
    }

    /** The cookies of `slot`'s storage (its console session), for native requests made as the page would. */
    static CookieManager cookies(String slot) {
        if (isDefault(slot) || !WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return CookieManager.getInstance();
        return ProfileStore.getInstance().getOrCreateProfile(name(slot)).getCookieManager();
    }

    /** The Cookie header `slot`'s console session sends to `url`, or null (none, or no such storage). */
    static String cookieHeader(String slot, String url) {
        if (isDefault(slot)) return CookieManager.getInstance().getCookie(url);
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return null;
        Profile profile = ProfileStore.getInstance().getProfile(name(slot));
        return profile == null ? null : profile.getCookieManager().getCookie(url);
    }

    /**
     * Forgets `slot`'s storage. The default one is emptied (a later account added
     * here starts clean); another one's profile is deleted, which WebView refuses
     * while a WebView still uses it: false then, and it is tried again at the next start.
     */
    static boolean clear(String slot) {
        if (isDefault(slot)) {
            CookieManager.getInstance().removeAllCookies(null);
            CookieManager.getInstance().flush();
            WebStorage.getInstance().deleteAllData();
            return true;
        }
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.MULTI_PROFILE)) return true;
        try {
            Profile profile = ProfileStore.getInstance().getProfile(name(slot));
            if (profile == null) return true;
            // Emptied first: if the profile is still in use, its sign-in is gone already.
            profile.getCookieManager().removeAllCookies(null);
            profile.getCookieManager().flush();
            profile.getWebStorage().deleteAllData();
            ProfileStore.getInstance().deleteProfile(name(slot)); // false: there was none
            return true;
        } catch (IllegalStateException e) {
            return false; // in use
        }
    }
}
