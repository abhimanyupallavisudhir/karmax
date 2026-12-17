package io.tavya.app.backup;

import java.util.Locale;
import java.util.Map;

/** An HTTP answer: status (0 = none came), headers by lower-case name, body text. */
public final class Response {
    public final int status;
    public final Map<String, String> headers;
    public final String text;

    public Response(int status, Map<String, String> headers, String text) {
        this.status = status;
        this.headers = headers;
        this.text = text == null ? "" : text;
    }

    public String header(String name) { return headers.get(name.toLowerCase(Locale.ROOT)); }

    /** tavya's reason, from its JSON `error`. */
    public String error() {
        try { String e = Json.str(Json.parse(text), "error"); return e == null ? "HTTP " + status : e; }
        catch (RuntimeException e) { return "HTTP " + status; }
    }
}
