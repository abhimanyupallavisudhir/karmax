package io.tavya.app.backup;

import java.io.IOException;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.io.UnsupportedEncodingException;
import java.nio.charset.StandardCharsets;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The tavya calls camera backup makes, as the signed-in person, on the paths
 * the console uses (wiki features/project-files): the folder listing, tus
 * resumable uploads (create, HEAD, PATCH) and one files/changes batch that
 * writes them, plus the storage meter to see whether room came back. Every
 * answer that is not a success is an Answer with its Policy outcome.
 */
public final class Server {

    /** A refused or failed call: what it means (Policy), its status and tavya's reason. */
    public static final class Answer extends IOException {
        public final Policy.Outcome outcome;
        public final int status;
        /** The server's offset, on a 409 to a part. */
        public final long offset;

        Answer(Policy.Outcome outcome, int status, String message, long offset) {
            super(message);
            this.outcome = outcome;
            this.status = status;
            this.offset = offset;
        }
    }

    /** One file to write: an upload at a path, a new file (`fresh`, expect: null) or a new version. */
    public static final class Write {
        public final String path;
        public final String upload;
        public final boolean fresh;
        public Write(String path, String upload, boolean fresh) { this.path = path; this.upload = upload; this.fresh = fresh; }
    }

    private final Http http;
    private final String origin;
    private final String projectId;
    private final String organizationId;
    private final Tokens tokens;

    public Server(Http http, String origin, String projectId, String organizationId, Tokens tokens) {
        this.http = http;
        this.origin = origin.replaceAll("/+$", "");
        this.projectId = projectId;
        this.organizationId = organizationId;
        this.tokens = tokens;
    }

    /** Which sign-in this is (the device token's grant), or null when unknown. */
    public String account() { return tokens.account(); }

    private String files() { return origin + "/api/projects/" + enc(projectId) + "/files"; }

    /** Sends with the access token; once more with a fresh one after a 401; no answer = status 0. */
    private Response call(Request request, Policy.Step step) throws Answer {
        for (int attempt = 0; ; attempt++) {
            String token;
            try { token = tokens.token(); }
            catch (SignedOut e) { throw new Answer(Policy.Outcome.SIGNED_OUT, 401, e.getMessage(), -1); }
            catch (IOException e) { throw new Answer(Policy.Outcome.TRANSIENT, 0, String.valueOf(e.getMessage()), -1); }
            request.header("authorization", "Bearer " + token);
            Response response;
            try { response = http.send(request); }
            catch (IOException e) { throw new Answer(Policy.Outcome.TRANSIENT, 0, e.getMessage() == null ? "No connection" : e.getMessage(), -1); }
            if (response.status == 401 && attempt == 0) { tokens.forget(); continue; }
            Policy.Outcome outcome = Policy.outcome(step, response.status);
            if (outcome != Policy.Outcome.OK) {
                long offset = -1;
                String at = response.header("upload-offset");
                if (at != null) try { offset = Long.parseLong(at); } catch (NumberFormatException ignored) { /* none */ }
                throw new Answer(outcome, response.status, response.error(), offset);
            }
            return response;
        }
    }

    /** The names in `folder` with their sizes (a folder's is -2); empty when it does not exist yet. */
    public Map<String, Long> list(String folder) throws Answer {
        Response r = call(new Request("GET", files() + "?path=" + enc(folder)), Policy.Step.LIST);
        Map<String, Long> names = new HashMap<>();
        if (r.status == 404) return names;
        Object parsed;
        try { parsed = Json.parse(r.text); } catch (RuntimeException e) { throw new Answer(Policy.Outcome.TRANSIENT, r.status, "Not JSON", -1); }
        Object entries = parsed instanceof Map ? ((Map<?, ?>) parsed).get("entries") : null;
        if (entries instanceof List) for (Object e : (List<?>) entries) {
            String name = Json.str(e, "name");
            if (name != null) names.put(name, "directory".equals(Json.str(e, "kind")) ? -2L : Json.num(e, "size", -1));
        }
        return names;
    }

    /** SHA-256 (hex) of the file at `path` as tavya has it now, or null when there is none (read and hashed as it streams). */
    public String hash(String path) throws Answer {
        Request request = new Request("GET", files() + "/raw?path=" + enc(path));
        request.hashBody = true;
        Response r = call(request, Policy.Step.LIST);
        return r.status == 200 ? r.text : null;
    }

    /** A new resumable upload of `size` bytes for `path`: its address. */
    public String create(String path, String filename, long size) throws Answer {
        Request request = new Request("POST", files() + "/uploads")
            .header("tus-resumable", "1.0.0")
            .header("upload-length", String.valueOf(size))
            .header("upload-metadata", "path " + b64(path) + ",filename " + b64(filename));
        Response r = call(request, Policy.Step.CREATE);
        String location = r.header("location");
        if (location == null) throw new Answer(Policy.Outcome.TRANSIENT, r.status, "No Location", -1);
        return location.startsWith("http") ? location : origin + location;
    }

    /** How many bytes of the upload tavya has. */
    public long offset(String location) throws Answer {
        Response r = call(new Request("HEAD", location).header("tus-resumable", "1.0.0"), Policy.Step.HEAD);
        try { return Long.parseLong(r.header("upload-offset")); }
        catch (RuntimeException e) { throw new Answer(Policy.Outcome.GONE, r.status, "No offset", -1); }
    }

    /** Sends `length` bytes of `source` from `offset`; the server's new offset. */
    public long patch(String location, long offset, Source source, long length) throws Answer {
        Request request = new Request("PATCH", location)
            .header("tus-resumable", "1.0.0")
            .header("content-type", "application/offset+octet-stream")
            .header("upload-offset", String.valueOf(offset));
        request.source = source;
        request.offset = offset;
        request.length = length;
        Response r = call(request, Policy.Step.PATCH);
        try { return Long.parseLong(r.header("upload-offset")); }
        catch (RuntimeException e) { throw new Answer(Policy.Outcome.TRANSIENT, r.status, "No offset", -1); }
    }

    /** Writes the uploads into the project: one batch, one version. */
    public void commit(List<Write> writes) throws Answer {
        StringBuilder body = new StringBuilder("{\"changes\":[");
        for (int i = 0; i < writes.size(); i++) {
            Write w = writes.get(i);
            if (i > 0) body.append(',');
            body.append("{\"op\":\"write\",\"path\":").append(Json.quote(w.path)).append(",\"upload\":").append(Json.quote(w.upload));
            if (w.fresh) body.append(",\"expect\":null");
            body.append('}');
        }
        body.append("]}");
        Request request = new Request("POST", files() + "/changes").header("content-type", "application/json");
        request.body = body.toString().getBytes(StandardCharsets.UTF_8);
        call(request, Policy.Step.COMMIT);
    }

    /** Whether the organization's storage has room again (a read of the storage meter); null when it can't be told. */
    public Boolean room() {
        if (organizationId == null) return null;
        try {
            Response r = call(new Request("GET", origin + "/api/organizations/" + enc(organizationId) + "/storage-usage"), Policy.Step.LIST);
            if (r.status != 200) return null;
            Object m = Json.parse(r.text);
            if ("full".equals(Json.str(m, "state"))) return false;
            long quota = Json.num(m, "quotaBytes", -1);
            return quota < 0 || Json.num(m, "usedBytes", 0) < quota;
        } catch (Answer | RuntimeException e) {
            return null;
        }
    }

    /** The upload's id, as files/changes names it. */
    public static String uploadId(String location) {
        try { return URLDecoder.decode(location.substring(location.lastIndexOf('/') + 1), "UTF-8"); }
        catch (UnsupportedEncodingException e) { throw new IllegalStateException(e); }
    }

    private static String enc(String s) {
        try { return URLEncoder.encode(s, "UTF-8").replace("+", "%20"); }
        catch (UnsupportedEncodingException e) { throw new IllegalStateException(e); }
    }

    private static final char[] B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".toCharArray();

    /** Base64 (java.util.Base64 is missing below Android 8). */
    static String b64(String s) {
        byte[] b = s.getBytes(StandardCharsets.UTF_8);
        StringBuilder out = new StringBuilder((b.length + 2) / 3 * 4);
        for (int i = 0; i < b.length; i += 3) {
            int n = (b[i] & 0xff) << 16 | (i + 1 < b.length ? (b[i + 1] & 0xff) << 8 : 0) | (i + 2 < b.length ? b[i + 2] & 0xff : 0);
            out.append(B64[n >> 18 & 63]).append(B64[n >> 12 & 63])
               .append(i + 1 < b.length ? B64[n >> 6 & 63] : '=').append(i + 2 < b.length ? B64[n & 63] : '=');
        }
        return out.toString();
    }
}
