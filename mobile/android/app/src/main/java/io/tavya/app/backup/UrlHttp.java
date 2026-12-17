package io.tavya.app.backup;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

/**
 * Http over HttpURLConnection, on the phone and on any JVM. A part streams
 * from its source in fixed-length mode (never held in memory whole). PATCH
 * goes as POST with tus's X-HTTP-Method-Override, since the JVM's
 * HttpURLConnection refuses the PATCH method (tavya honours the override on
 * resumable uploads).
 */
public final class UrlHttp implements Http {

    private final int connectMs;
    private final int readMs;

    public UrlHttp() { this(15_000, 120_000); }

    public UrlHttp(int connectMs, int readMs) { this.connectMs = connectMs; this.readMs = readMs; }

    @Override
    public Response send(Request request) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(request.url).openConnection();
        try {
            String method = request.method;
            if (method.equals("PATCH")) { method = "POST"; c.setRequestProperty("X-HTTP-Method-Override", "PATCH"); }
            c.setRequestMethod(method);
            c.setInstanceFollowRedirects(false);
            c.setConnectTimeout(connectMs);
            c.setReadTimeout(readMs);
            c.setUseCaches(false);
            for (Map.Entry<String, String> h : request.headers.entrySet()) c.setRequestProperty(h.getKey(), h.getValue());
            if (request.source != null) {
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(request.length);
                byte[] buffer = new byte[64 * 1024];
                try (InputStream in = request.source.from(request.offset); OutputStream out = c.getOutputStream()) {
                    long left = request.length;
                    while (left > 0) {
                        int n = in.read(buffer, 0, (int) Math.min(buffer.length, left));
                        if (n < 0) throw new IOException("The file got shorter while it was sent");
                        out.write(buffer, 0, n);
                        left -= n;
                    }
                }
            } else if (request.body != null) {
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(request.body.length);
                try (OutputStream out = c.getOutputStream()) { out.write(request.body); }
            } else if (method.equals("POST")) {
                c.setDoOutput(true);
                c.setFixedLengthStreamingMode(0);
                c.getOutputStream().close();
            }
            int status = c.getResponseCode();
            Map<String, String> headers = new HashMap<>();
            for (Map.Entry<String, List<String>> h : c.getHeaderFields().entrySet())
                if (h.getKey() != null && !h.getValue().isEmpty()) headers.put(h.getKey().toLowerCase(Locale.ROOT), h.getValue().get(0));
            InputStream body = status >= 400 ? c.getErrorStream() : (request.method.equals("HEAD") ? null : c.getInputStream());
            if (request.hashBody && status == 200 && body != null) return new Response(status, headers, hash(body));
            return new Response(status, headers, body == null ? "" : read(body));
        } finally {
            c.disconnect();
        }
    }

    private static String hash(InputStream in) throws IOException {
        try (InputStream stream = in) {
            java.security.MessageDigest digest = java.security.MessageDigest.getInstance("SHA-256");
            byte[] buffer = new byte[64 * 1024];
            for (int n; (n = stream.read(buffer)) > 0; ) digest.update(buffer, 0, n);
            return Names.hex(digest.digest());
        } catch (java.security.NoSuchAlgorithmException e) {
            throw new IOException(e);
        }
    }

    private static String read(InputStream in) throws IOException {
        try (InputStream stream = in; ByteArrayOutputStream out = new ByteArrayOutputStream()) {
            byte[] buffer = new byte[8192];
            for (int n; (n = stream.read(buffer)) > 0; ) out.write(buffer, 0, n);
            return out.toString("UTF-8");
        }
    }
}
