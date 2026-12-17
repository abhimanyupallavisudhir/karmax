package io.tavya.app.backup;

import java.util.Map;

/**
 * What this device knows of one asset (wiki features/project-files § Camera
 * backup): pending, done (its path and the SHA-256 of the bytes sent) or
 * skipped (tavya refused it ASSET_TRIES times). `location` is its resumable
 * upload while one is open, so a killed app goes on with the same one.
 */
public final class Record {
    public static final String PENDING = "p", DONE = "d", SKIPPED = "s";

    public final String key;
    public String name;
    public long created;
    public long size;
    public String sig;
    public boolean video;
    public String state = PENDING;
    /** SHA-256 (hex) of the bytes backed up. */
    public String fp;
    /** Where it is in the project (decided once, kept for its new versions). */
    public String path;
    /** The open resumable upload's address. */
    public String location;
    /** SHA-256 of the bytes `location` is uploading (an asset edited meanwhile starts a new upload). */
    public String sending;
    public int fails;
    /** A files/changes naming this upload was sent and its answer not seen yet (lost, or the app killed): the next try checks the destination first. */
    public boolean committing;
    /** The phone could not read it (readFails times); not tried again before retryAt. Never a refusal: it is not skipped. */
    public int readFails;
    public long retryAt;

    public Record(String key, String name, long created, long size, String sig, boolean video) {
        this.key = key;
        this.name = name;
        this.created = created;
        this.size = size;
        this.sig = sig;
        this.video = video;
    }

    String toJson() {
        StringBuilder out = new StringBuilder(160).append("{\"k\":").append(Json.quote(key))
            .append(",\"n\":").append(Json.quote(name)).append(",\"c\":").append(created).append(",\"z\":").append(size)
            .append(",\"g\":").append(Json.quote(sig)).append(",\"s\":\"").append(state).append('"');
        if (video) out.append(",\"v\":1");
        if (fp != null) out.append(",\"f\":").append(Json.quote(fp));
        if (path != null) out.append(",\"p\":").append(Json.quote(path));
        if (location != null) out.append(",\"l\":").append(Json.quote(location));
        if (sending != null) out.append(",\"h\":").append(Json.quote(sending));
        if (fails > 0) out.append(",\"e\":").append(fails);
        if (committing) out.append(",\"w\":1");
        if (readFails > 0) out.append(",\"rf\":").append(readFails).append(",\"rt\":").append(retryAt);
        return out.append('}').toString();
    }

    static Record fromJson(Map<?, ?> m) {
        Record r = new Record(Json.str(m, "k"), Json.str(m, "n"), Json.num(m, "c", 0), Json.num(m, "z", -1), Json.str(m, "g"), Json.num(m, "v", 0) == 1);
        String state = Json.str(m, "s");
        r.state = state == null ? PENDING : state;
        r.fp = Json.str(m, "f");
        r.path = Json.str(m, "p");
        r.location = Json.str(m, "l");
        r.sending = Json.str(m, "h");
        r.fails = (int) Json.num(m, "e", 0);
        r.committing = Json.num(m, "w", 0) == 1;
        r.readFails = (int) Json.num(m, "rf", 0);
        r.retryAt = Json.num(m, "rt", 0);
        return r;
    }

    Record copy() {
        Record r = new Record(key, name, created, size, sig, video);
        r.state = state; r.fp = fp; r.path = path; r.location = location; r.sending = sending; r.fails = fails;
        r.committing = committing; r.readFails = readFails; r.retryAt = retryAt;
        return r;
    }
}
