package io.tavya.app.backup;

/**
 * What each answer from tavya means for camera backup, and how long to wait
 * after it (shared with iOS: mobile/shared/camera-backup-vectors.json).
 *
 * A stop (storage full, lost access) is looked at again after a wait that
 * doubles up to a bound, and only with a read (the storage meter) or, for
 * access, the next upload's creation: never a loop of refused writes.
 */
public final class Policy {

    public enum Step { CREATE, HEAD, PATCH, COMMIT, LIST }

    public enum Outcome {
        OK("ok"),
        /** Try again in a moment: no connection, a restart, a busy upload, a rate limit. */
        TRANSIENT("transient"),
        /** The organization's storage is used up (507). */
        STORAGE_FULL("storage-full"),
        /** The sign-in is gone (revoked, expired, signed out). */
        SIGNED_OUT("signed-out"),
        /** No longer allowed to add files to the project, or it is gone. */
        NO_PERMISSION("no-permission"),
        /** The upload is gone (expired, given up): make a new one. */
        GONE("gone"),
        /** The server is elsewhere in the upload than we thought: go on from its offset. */
        RESYNC("resync"),
        /** A name is taken (or the data was busy): look again and rename what clashes. */
        CLASH("clash"),
        /** tavya refuses this one file; the rest go on. */
        ASSET_FAILED("asset-failed");

        public final String id;
        Outcome(String id) { this.id = id; }

        public static Outcome of(String id) {
            for (Outcome o : values()) if (o.id.equals(id)) return o;
            throw new IllegalArgumentException(id);
        }
    }

    /** Parts last about this long at the rate the last one went… */
    static final long PART_SECONDS = 20;
    /** …within these bounds: a kill or a drop re-sends at most PART_MAX. */
    public static final long PART_MIN = 8L * 1024 * 1024;
    public static final long PART_MAX = 64L * 1024 * 1024;
    /** Consecutive transient failures before a run gives up and waits for its next start. */
    static final int TRANSIENT_TRIES = 6;
    /** A file tavya refuses this often is skipped (until it changes on the phone). */
    static final int ASSET_TRIES = 3;

    private Policy() {}

    public static Outcome outcome(Step step, int status) {
        if (status == 401) return Outcome.SIGNED_OUT;
        if (status == 0 || status == 408 || status == 423 || status == 429 || (status >= 500 && status != 501 && status != 507))
            return Outcome.TRANSIENT;
        if (status == 507) return Outcome.STORAGE_FULL;
        switch (step) {
            case CREATE:
                if (status == 201) return Outcome.OK;
                if (status == 403 || status == 404) return Outcome.NO_PERMISSION;
                return Outcome.ASSET_FAILED;
            case HEAD:
                if (status == 200) return Outcome.OK;
                return Outcome.GONE;
            case PATCH:
                if (status == 204) return Outcome.OK;
                if (status == 409) return Outcome.RESYNC;
                return Outcome.GONE;
            case COMMIT:
                if (status >= 200 && status < 300) return Outcome.OK;
                if (status == 409) return Outcome.CLASH;
                if (status == 403 || status == 404) return Outcome.NO_PERMISSION;
                return Outcome.ASSET_FAILED;
            case LIST:
            default:
                if (status == 200 || status == 404) return Outcome.OK;
                if (status == 403) return Outcome.NO_PERMISSION;
                return Outcome.TRANSIENT;
        }
    }

    public static long backoffMs(Outcome outcome, int attempt) {
        long base, max;
        switch (outcome) {
            case STORAGE_FULL: base = 900; max = 21_600; break;
            case NO_PERMISSION: base = 3_600; max = 86_400; break;
            default: base = 1; max = 30;
        }
        long seconds = base;
        for (int i = 0; i < attempt && seconds < max; i++) seconds *= 2;
        return Math.min(seconds, max) * 1000;
    }

    /** When a file the phone could not read is tried again: 1 min, doubling to 6 h (never skipped for it). */
    public static long readBackoffMs(int attempt) {
        long seconds = 60;
        for (int i = 0; i < attempt && seconds < 21_600; i++) seconds *= 2;
        return Math.min(seconds, 21_600) * 1000;
    }

    /** The next part's size after `bytes` went in `ms`. */
    public static long nextPart(long bytes, long ms) {
        double rate = bytes / (double) Math.max(ms, 50) * 1000;
        long mib = 1024L * 1024;
        long size = Math.round(rate * PART_SECONDS / mib) * mib;
        return Math.max(PART_MIN, Math.min(PART_MAX, size));
    }
}
