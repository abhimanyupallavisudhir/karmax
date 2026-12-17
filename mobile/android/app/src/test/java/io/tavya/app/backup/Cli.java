package io.tavya.app.backup;

import java.io.File;
import java.io.FileInputStream;
import java.io.FileNotFoundException;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.TimeZone;
import java.util.concurrent.atomic.AtomicLong;

/**
 * Camera backup's engine on a computer, against a real tavya: the end-to-end
 * test (tests/camera-backup.test.ts) and the benchmark run the phone's own
 * classes through this. The "photos" are files a manifest lists:
 * [{key, file, name, created, video}] (sig = size + modified time).
 *
 *   java io.tavya.app.backup.Cli <origin> <token> <projectId> <organizationId> <state dir> <manifest>
 *        [--parallel N] [--manual] [--since MS] [--no-videos] [--exit-after-bytes N] [--exit-after-commit]
 *
 * Prints each status as a JSON line, then {"result":…} with bytes sent, time and peak heap.
 * --exit-after-bytes ends the process abruptly (a kill) once that many bytes were read for parts.
 */
public final class Cli {

    public static void main(String[] args) throws Exception {
        String origin = args[0], token = args[1], projectId = args[2], organizationId = args[3];
        File state = new File(args[4]);
        File manifest = new File(args[5]);
        int parallel = 3;
        boolean manual = false;
        long since = 0;
        boolean videos = true;
        long exitAfter = -1;
        boolean exitAfterCommit = false;
        for (int i = 6; i < args.length; i++) {
            switch (args[i]) {
                case "--parallel": parallel = Integer.parseInt(args[++i]); break;
                case "--manual": manual = true; break;
                case "--since": since = Long.parseLong(args[++i]); break;
                case "--no-videos": videos = false; break;
                case "--exit-after-bytes": exitAfter = Long.parseLong(args[++i]); break;
                case "--exit-after-commit": exitAfterCommit = true; break;
                default: throw new IllegalArgumentException(args[i]);
            }
        }
        Settings settings = new Settings();
        settings.enabled = true;
        settings.projectId = projectId;
        settings.organizationId = organizationId;
        settings.since = since;
        settings.videos = videos;
        settings.wifiOnly = true;

        AtomicLong sent = new AtomicLong();
        AtomicLong peak = new AtomicLong();
        long limit = exitAfter;
        Library library = new FolderLibrary(manifest, sent, limit);
        Tokens tokens = new Tokens() {
            @Override public String token() { return token; }
            @Override public void forget() {}
        };
        Device device = new Device() {
            @Override public long now() { return System.currentTimeMillis(); }
            @Override public TimeZone zone() { return TimeZone.getTimeZone("UTC"); }
            @Override public boolean onAllowedNetwork(boolean wifiOnly) { return true; }
            @Override public void sleep(long ms) throws InterruptedException { Thread.sleep(Math.min(ms, 2_000)); }
        };
        Thread sampler = new Thread(() -> {
            Runtime rt = Runtime.getRuntime();
            while (!Thread.currentThread().isInterrupted()) {
                peak.accumulateAndGet(rt.totalMemory() - rt.freeMemory(), Math::max);
                try { Thread.sleep(50); } catch (InterruptedException e) { return; }
            }
        });
        sampler.setDaemon(true);
        sampler.start();
        long started = System.nanoTime();
        state.mkdirs();
        Status status;
        try (RecordStore store = new RecordStore(new File(state, "records-" + projectId + ".log"))) {
            UrlHttp url = new UrlHttp();
            boolean dieAfterCommit = exitAfterCommit;
            // --exit-after-commit: tavya applies the first files/changes, then the process dies before reading its answer.
            Http http = request -> {
                Response response = url.send(request);
                if (dieAfterCommit && request.url.endsWith("/files/changes")) { System.out.flush(); Runtime.getRuntime().halt(137); }
                return response;
            };
            Engine engine = new Engine(settings, store, library, new Server(http, origin, projectId, organizationId, tokens), device,
                s -> System.out.println(s.toJson()));
            engine.parallel = parallel;
            status = engine.run(Long.MAX_VALUE, manual);
        }
        long ms = (System.nanoTime() - started) / 1_000_000;
        sampler.interrupt();
        System.out.println("{\"result\":" + status.toJson() + ",\"sent\":" + sent.get() + ",\"ms\":" + ms + ",\"peakHeap\":" + peak.get() + "}");
        System.out.flush();
    }

    /** Files listed in a manifest, as a phone's library. */
    static final class FolderLibrary implements Library {
        private final File manifest;
        private final AtomicLong sent;
        private final long exitAfter;

        FolderLibrary(File manifest, AtomicLong sent, long exitAfter) { this.manifest = manifest; this.sent = sent; this.exitAfter = exitAfter; }

        @Override public Access access() { return Access.GRANTED; }

        @SuppressWarnings("unchecked")
        private List<Map<String, Object>> entries() throws IOException {
            return (List<Map<String, Object>>) Json.parse(new String(Files.readAllBytes(manifest.toPath()), StandardCharsets.UTF_8));
        }

        @Override
        public Changes changes(String cursor) throws IOException {
            List<Asset> assets = new ArrayList<>();
            for (Map<String, Object> e : entries()) {
                File file = new File(manifest.getParentFile(), Json.str(e, "file"));
                if (!file.exists()) continue;
                assets.add(new Asset(Json.str(e, "key"), Json.str(e, "name"), Json.num(e, "created", 0), file.length(),
                    file.length() + ":" + file.lastModified(), Json.bool(e, "video", false)));
            }
            return new Changes(assets, String.valueOf(System.currentTimeMillis()));
        }

        @Override
        public Source open(String key) throws IOException {
            for (Map<String, Object> e : entries()) {
                if (!key.equals(Json.str(e, "key"))) continue;
                File file = new File(manifest.getParentFile(), Json.str(e, "file"));
                if (!file.exists()) break;
                return new Source() {
                    private boolean hashed;
                    @Override public long size() { return file.length(); }
                    @Override public InputStream from(long offset) throws IOException {
                        FileInputStream in = new FileInputStream(file);
                        in.getChannel().position(offset);
                        // The first read from 0 is the fingerprint; the rest are parts.
                        boolean part = hashed || offset > 0;
                        hashed = true;
                        if (!part) return in;
                        return new FilterInputStream(in) {
                            @Override public int read(byte[] b, int off, int len) throws IOException {
                                int n = super.read(b, off, len);
                                if (n > 0 && sent.addAndGet(n) > exitAfter && exitAfter >= 0) {
                                    System.out.flush();
                                    Runtime.getRuntime().halt(137);
                                }
                                return n;
                            }
                        };
                    }
                    @Override public void close() {}
                };
            }
            throw new FileNotFoundException(key);
        }
    }
}
