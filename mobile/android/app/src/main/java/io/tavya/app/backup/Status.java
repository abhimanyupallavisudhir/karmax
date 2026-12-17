package io.tavya.app.backup;

/**
 * What camera backup is doing, for the console's status line: off, scanning,
 * uploading ("Backing up 34 of 1,204"), waiting (for Wi-Fi), done ("Up to
 * date") or stopped with its reason (storage-full, signed-out,
 * no-permission, no-photos, phone-full) and when it looks again (`next`).
 */
public final class Status {
    public String state = "off";
    public int done;
    public int total;
    public int skipped;
    /** Files the phone could not read (tried again later, never skipped). */
    public int unread;
    public String reason;
    public String detail;
    public long at;
    public long next;

    public Status copy() {
        Status s = new Status();
        s.state = state; s.done = done; s.total = total; s.skipped = skipped; s.unread = unread; s.reason = reason; s.detail = detail; s.at = at; s.next = next;
        return s;
    }

    public String toJson() {
        return "{\"state\":" + Json.quote(state) + ",\"done\":" + done + ",\"total\":" + total + ",\"skipped\":" + skipped + ",\"unread\":" + unread
            + ",\"reason\":" + Json.quote(reason) + ",\"detail\":" + Json.quote(detail) + ",\"at\":" + at + ",\"next\":" + next + "}";
    }

    public static Status fromJson(String json) {
        Status s = new Status();
        if (json == null) return s;
        Object m;
        try { m = Json.parse(json); } catch (RuntimeException e) { return s; }
        String state = Json.str(m, "state");
        s.state = state == null ? "off" : state;
        s.done = (int) Json.num(m, "done", 0);
        s.total = (int) Json.num(m, "total", 0);
        s.skipped = (int) Json.num(m, "skipped", 0);
        s.unread = (int) Json.num(m, "unread", 0);
        s.reason = Json.str(m, "reason");
        s.detail = Json.str(m, "detail");
        s.at = Json.num(m, "at", 0);
        s.next = Json.num(m, "next", 0);
        return s;
    }
}
