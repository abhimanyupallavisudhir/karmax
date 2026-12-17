package io.tavya.app.backup;

import java.util.LinkedHashMap;
import java.util.Map;

/** An HTTP request: a body of bytes, or `length` bytes of `source` from `offset` (a part, streamed). */
public final class Request {
    public final String method;
    public final String url;
    public final Map<String, String> headers = new LinkedHashMap<>();
    public byte[] body;
    public Source source;
    public long offset;
    public long length;
    /** Answer the SHA-256 (hex) of the response body as `text`, not the body: a file read only to compare it. */
    public boolean hashBody;

    public Request(String method, String url) { this.method = method; this.url = url; }

    public Request header(String name, String value) { headers.put(name, value); return this; }
}
