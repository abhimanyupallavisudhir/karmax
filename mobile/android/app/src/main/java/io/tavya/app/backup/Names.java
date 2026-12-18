package io.tavya.app.backup;

import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.text.Normalizer;
import java.util.Calendar;
import java.util.TimeZone;

/**
 * Where a photo goes: Camera/<YYYY>/<MM>/<its own name> at the project's top
 * level, the month of when it was taken in the phone's zone, so no folder
 * grows past what a month of photos holds. A name another file already has
 * takes a suffix from the asset itself, never from the order things arrived
 * in: the same photo gets the same name on every try and from every device.
 * The rules are shared with iOS (mobile/shared/camera-backup-vectors.json).
 */
public final class Names {

    /** Room for the name and a clash suffix " (xxxxxxxxxxxx)" within the 255 bytes file systems allow. */
    public static final int MAX_BYTES = 200;
    public static final String ROOT = "Camera";

    private Names() {}

    public static String folder(long createdMs, TimeZone zone) {
        // Calendar, not java.time: the app runs on Android 7 (API 24), where java.time is missing.
        // Gregorian whatever the phone's locale (a Buddhist or Japanese calendar would name other years).
        Calendar at = new java.util.GregorianCalendar(zone, java.util.Locale.ROOT);
        at.setTimeInMillis(createdMs);
        return String.format(java.util.Locale.ROOT, "%s/%04d/%02d", ROOT, at.get(Calendar.YEAR), at.get(Calendar.MONTH) + 1);
    }

    /** `name` as one safe file name: never a path, no control characters, NFC, at most MAX_BYTES. */
    public static String safe(String name) {
        String n = Normalizer.normalize(name == null ? "" : name, Normalizer.Form.NFC);
        StringBuilder out = new StringBuilder(n.length());
        for (int i = 0; i < n.length(); i++) {
            char c = n.charAt(i);
            if (c == '/' || c == '\\') out.append('_');
            else if (c >= 0x20 && c != 0x7f) out.append(c);
        }
        String s = out.toString().trim();
        if (s.isEmpty() || s.equals(".") || s.equals("..")) return "photo";
        if (s.getBytes(StandardCharsets.UTF_8).length <= MAX_BYTES) return s;
        int dot = extensionAt(s);
        String ext = dot < 0 ? "" : s.substring(dot);
        String base = dot < 0 ? s : s.substring(0, dot);
        int room = MAX_BYTES - ext.getBytes(StandardCharsets.UTF_8).length;
        return cut(base, Math.max(1, room)) + ext;
    }

    /** `name` for the asset `key` when another file has it: "IMG_0001 (d9529d).HEIC" (12 hex digits when `longer`). */
    public static String clash(String name, String key, boolean longer) {
        String hex = sha256(key).substring(0, longer ? 12 : 6);
        int dot = extensionAt(name);
        return dot < 0 ? name + " (" + hex + ")" : name.substring(0, dot) + " (" + hex + ")" + name.substring(dot);
    }

    /** Where the extension starts, or -1 (none, or a name like ".hidden"). */
    static int extensionAt(String name) {
        int dot = name.lastIndexOf('.');
        return dot <= 0 ? -1 : dot;
    }

    private static String cut(String s, int bytes) {
        StringBuilder out = new StringBuilder();
        int used = 0;
        for (int i = 0; i < s.length(); ) {
            int cp = s.codePointAt(i);
            int size = new String(Character.toChars(cp)).getBytes(StandardCharsets.UTF_8).length;
            if (used + size > bytes) break;
            out.appendCodePoint(cp);
            used += size;
            i += Character.charCount(cp);
        }
        return out.toString();
    }

    static String sha256(String text) {
        try {
            return hex(MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8)));
        } catch (Exception e) {
            throw new IllegalStateException(e);
        }
    }

    static String hex(byte[] bytes) {
        StringBuilder out = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) out.append(Character.forDigit((b >> 4) & 0xf, 16)).append(Character.forDigit(b & 0xf, 16));
        return out.toString();
    }
}
