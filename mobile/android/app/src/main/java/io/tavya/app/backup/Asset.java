package io.tavya.app.backup;

/**
 * One file on the phone to back up: a photo, a video, or one half of a Live
 * Photo (its still and its video are two assets, side by side in the folder).
 * `sig` changes whenever the phone may have changed the file (cheap to read:
 * dates and sizes); the bytes are then checked against what was sent.
 */
public final class Asset {
    public final String key;
    public final String name;
    public final long created;
    public final long size;
    public final String sig;
    public final boolean video;

    public Asset(String key, String name, long created, long size, String sig, boolean video) {
        this.key = key;
        this.name = name;
        this.created = created;
        this.size = size;
        this.sig = sig;
        this.video = video;
    }
}
