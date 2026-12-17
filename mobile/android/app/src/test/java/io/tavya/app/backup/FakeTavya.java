package io.tavya.app.backup;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.URI;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Base64;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;

/**
 * A stand-in for the parts of tavya camera backup uses, following the real
 * server's rules (src/gateway/server.ts, src/world/resumable-uploads.ts): tus
 * create/HEAD/PATCH (a part's bytes kept as they arrive), files/changes with
 * `expect`, the folder listing and the storage meter. The end-to-end test
 * (tests/camera-backup.test.ts) runs the same engine against the real server.
 */
final class FakeTavya implements Http {

    static final class Upload { String path; long size; ByteArrayOutputStream bytes = new ByteArrayOutputStream(); }

    /** path → versions of its bytes (newest last). */
    final Map<String, List<byte[]>> files = new TreeMap<>();
    final Map<String, Upload> uploads = new LinkedHashMap<>();
    final List<String> requests = new ArrayList<>();
    final List<Map<String, Object>> ops = new ArrayList<>();
    long bytesReceived;
    int uploadCounter;

    // Knobs.
    int createStatus = 0;          // answer every create with this (0: normal)
    int commitStatus = 0;          // answer the next commits with this
    int commitStatusTimes = 0;
    boolean full = false;          // quota used up: creates and commits answer 507
    long dropPartAfter = -1;       // cut the next part after this many of its bytes
    boolean listForbidden = false;
    int loseCommitReplies = 0;     // apply the next commits, then drop the connection before the answer
    int commits;                   // files/changes calls that were applied

    @Override
    public synchronized Response send(Request request) throws IOException {
        URI uri = URI.create(request.url);
        String path = uri.getRawPath();
        String method = request.method;
        if ("POST".equals(method) && "PATCH".equals(request.headers.get("x-http-method-override"))) method = "PATCH";
        requests.add(method + " " + path + (uri.getRawQuery() == null ? "" : "?" + uri.getRawQuery()));
        if (!"Bearer good".equals(request.headers.get("authorization"))) return answer(401, "{\"error\":\"sign in\"}");
        if (path.equals("/api/projects/p1/files") && method.equals("GET")) return list(query(uri).get("path"));
        if (path.equals("/api/projects/p1/files/raw") && method.equals("GET")) {
            List<byte[]> versions = files.get(query(uri).get("path"));
            if (versions == null) return answer(404, "{\"error\":\"Nothing here\"}");
            byte[] newest = versions.get(versions.size() - 1);
            if (!request.hashBody) return answer(200, new String(newest, StandardCharsets.ISO_8859_1));
            try { return answer(200, Names.hex(java.security.MessageDigest.getInstance("SHA-256").digest(newest))); }
            catch (Exception e) { throw new IOException(e); }
        }
        if (path.equals("/api/projects/p1/files/uploads") && method.equals("POST")) return create(request);
        if (path.startsWith("/api/projects/p1/files/uploads/")) {
            Upload upload = uploads.get(path.substring(path.lastIndexOf('/') + 1));
            if (upload == null) return answer(404, "{}");
            if (method.equals("HEAD")) return answer(200, "", "upload-offset", String.valueOf(upload.bytes.size()));
            if (method.equals("PATCH")) return patch(upload, request);
        }
        if (path.equals("/api/projects/p1/files/changes") && method.equals("POST")) {
            Response answer = changes(new String(request.body, StandardCharsets.UTF_8));
            if (answer.status == 200) commits++;
            if (answer.status == 200 && loseCommitReplies > 0) { loseCommitReplies--; throw new IOException("connection reset after the commit"); }
            return answer;
        }
        if (path.equals("/api/organizations/o1/storage-usage")) return answer(200, full ? "{\"usedBytes\":100,\"quotaBytes\":100,\"state\":\"full\"}" : "{\"usedBytes\":10,\"quotaBytes\":100,\"state\":\"ok\"}");
        return answer(404, "{\"error\":\"Nothing here\"}");
    }

    private Response list(String folder) {
        if (listForbidden) return answer(403, "{\"error\":\"no\"}");
        String prefix = folder + "/";
        StringBuilder entries = new StringBuilder();
        boolean any = false;
        for (Map.Entry<String, List<byte[]>> file : files.entrySet()) {
            if (!file.getKey().startsWith(prefix) || file.getKey().substring(prefix.length()).contains("/")) continue;
            if (any) entries.append(',');
            any = true;
            byte[] newest = file.getValue().get(file.getValue().size() - 1);
            entries.append("{\"name\":").append(Json.quote(file.getKey().substring(prefix.length()))).append(",\"kind\":\"file\",\"size\":").append(newest.length).append('}');
        }
        if (!any) return answer(404, "{\"error\":\"Nothing here\"}");
        return answer(200, "{\"kind\":\"directory\",\"entries\":[" + entries + "]}");
    }

    private Response create(Request request) {
        if (createStatus != 0) return answer(createStatus, "{\"error\":\"refused\"}");
        long size = Long.parseLong(request.headers.get("upload-length"));
        if (full) return answer(507, "{\"error\":\"Not enough storage: the organization’s storage quota is used up.\"}");
        Map<String, String> meta = new HashMap<>();
        for (String pair : request.headers.get("upload-metadata").split(",")) {
            String[] kv = pair.trim().split(" ");
            meta.put(kv[0], new String(Base64.getDecoder().decode(kv[1]), StandardCharsets.UTF_8));
        }
        Upload upload = new Upload();
        upload.path = meta.get("path");
        upload.size = size;
        String id = "u" + (++uploadCounter);
        uploads.put(id, upload);
        return answer(201, "{}", "location", "/api/projects/p1/files/uploads/" + id);
    }

    private Response patch(Upload upload, Request request) throws IOException {
        long offset = Long.parseLong(request.headers.get("upload-offset"));
        if (offset != upload.bytes.size()) return answer(409, "{}", "upload-offset", String.valueOf(upload.bytes.size()));
        if (full) return answer(507, "{}");
        try (InputStream in = request.source.from(request.offset)) {
            byte[] buffer = new byte[8192];
            long left = request.length;
            while (left > 0) {
                int n = in.read(buffer, 0, (int) Math.min(buffer.length, left));
                if (n < 0) break;
                if (dropPartAfter >= 0 && n > dropPartAfter) n = (int) dropPartAfter;
                upload.bytes.write(buffer, 0, n);
                bytesReceived += n;
                left -= n;
                if (dropPartAfter >= 0) {
                    dropPartAfter -= n;
                    if (dropPartAfter <= 0) { dropPartAfter = -1; throw new IOException("connection reset"); }
                }
            }
        }
        if (upload.bytes.size() > upload.size) return answer(413, "{}");
        return answer(204, "", "upload-offset", String.valueOf(upload.bytes.size()));
    }

    @SuppressWarnings("unchecked")
    private Response changes(String body) {
        if (commitStatusTimes > 0) { commitStatusTimes--; return answer(commitStatus, "{\"error\":\"refused\"}"); }
        if (full) return answer(507, "{\"error\":\"Not enough storage: the organization’s storage quota is used up.\"}");
        List<Map<String, Object>> changes = (List<Map<String, Object>>) ((Map<String, Object>) Json.parse(body)).get("changes");
        // One batch: all or nothing, as the server's.
        for (Map<String, Object> op : changes) {
            if (!"write".equals(op.get("op"))) return answer(400, "{\"error\":\"only writes\"}");
            Upload upload = uploads.get((String) op.get("upload"));
            // As the server: an upload already written (or expired) is gone; one not complete is a conflict.
            if (upload == null) return answer(400, "{\"error\":\"That upload is gone\"}");
            if (upload.bytes.size() != upload.size) return answer(409, "{\"error\":\"not complete\"}");
            if (op.containsKey("expect") && op.get("expect") == null && files.containsKey((String) op.get("path")))
                return answer(409, "{\"error\":\"already exists.\"}");
        }
        for (Map<String, Object> op : changes) {
            ops.add(op);
            Upload upload = uploads.remove((String) op.get("upload"));
            files.computeIfAbsent((String) op.get("path"), k -> new ArrayList<>()).add(upload.bytes.toByteArray());
        }
        return answer(200, "{\"commits\":[]}");
    }

    private static Map<String, String> query(URI uri) {
        Map<String, String> out = new HashMap<>();
        if (uri.getRawQuery() == null) return out;
        for (String pair : uri.getRawQuery().split("&")) {
            int at = pair.indexOf('=');
            out.put(at < 0 ? pair : pair.substring(0, at), at < 0 ? "" : URLDecoder.decode(pair.substring(at + 1), StandardCharsets.UTF_8));
        }
        return out;
    }

    private static Response answer(int status, String text, String... headers) {
        Map<String, String> map = new HashMap<>();
        for (int i = 0; i + 1 < headers.length; i += 2) map.put(headers[i], headers[i + 1]);
        return new Response(status, map, text);
    }

    int count(String prefix) {
        int n = 0;
        for (String request : requests) if (request.startsWith(prefix)) n++;
        return n;
    }
}
