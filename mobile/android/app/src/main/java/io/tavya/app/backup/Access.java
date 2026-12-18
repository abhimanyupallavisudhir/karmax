package io.tavya.app.backup;

/** What the person allowed: every photo, only those they chose (iOS Limited, Android 14 partial), none, or not asked yet. */
public enum Access {
    GRANTED("granted"), LIMITED("limited"), DENIED("denied"), UNDETERMINED("undetermined");

    public final String id;
    Access(String id) { this.id = id; }
}
