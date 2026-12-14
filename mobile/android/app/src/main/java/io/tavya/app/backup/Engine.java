package io.tavya.app.backup;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.ArrayList;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Camera backup's one run (wiki features/project-files § Camera backup), the
 * same on every start — the app opened, a new photo, a background task:
 *
 * 1. Stops first: a full storage or lost access is looked at again only after
 *    its wait (and a full storage only with a read of the storage meter); a
 *    sign-out until the app is signed in again; no photo access until given.
 * 2. Discover: the library's changes since the last cursor become pending
 *    records (a changed asset is pending again; `since` and Videos filter).
 * 3. Upload, newest first, a few at a time: read the asset, compare its
 *    SHA-256 with what was sent (same bytes: nothing to do), name it once
 *    (Names; a same-name same-size file already there is adopted), send it
 *    as a tus resumable upload (an open one resumes at tavya's offset), and
 *    write finished uploads in batches with one files/changes each (a new
 *    file with expect: null, an edited one as a new version of its path).
 *
 * Nothing here deletes in tavya. Until the deadline (a background task's
 * time) or a stop; what is left stays pending for the next run.
 */
public final class Engine {

    public interface Listener { void status(Status status); }

    /** Thrown by the killAfterDrop test hook: the "process" ends there. */
    public static final class Killed extends RuntimeException {
        Killed() { super("killed"); }
    }

    /** Files written per files/changes batch. */
    public static final int BATCH = 20;

    // Test hooks (tests only).
    static volatile boolean killAfterDrop;
    static volatile Runnable beforeCommit;
    static volatile Runnable afterFile;

    /** Uploads at once: three, as the console's tray (each part waits ~0.2 s on the repository's lock). */
    public int parallel = 3;

    private final Settings settings;
    private final RecordStore store;
    private final Library library;
    private final Server server;
    private final Device device;
    private final Listener listener;

    private final Status status = new Status();
    private final Map<String, Map<String, Long>> folders = new HashMap<>();
    private final Set<String> reserved = new HashSet<>();
    private final List<Item> written = new ArrayList<>();
    private final Object commitLock = new Object();
    private volatile Server.Answer stop;
    private volatile String waiting;
    private boolean succeeded;

    /** A finished upload waiting to be written. */
    private static final class Item {
        Record record;
        String upload;
        String fp;
        boolean fresh;
    }

    public Engine(Settings settings, RecordStore store, Library library, Server server, Device device, Listener listener) {
        this.settings = settings;
        this.store = store;
        this.library = library;
        this.server = server;
        this.device = device;
        this.listener = listener == null ? s -> {} : listener;
    }

    /** One run until `deadline` (device time); `manual`: the person asked (a stop is looked at now). */
    public Status run(long deadline, boolean manual) throws IOException {
        status.at = device.now();
        status.skipped = store.count(Record.SKIPPED);
        if (!settings.enabled || settings.projectId == null) return finish("off", null);
        Access access = library.access();
        if (access == Access.DENIED || access == Access.UNDETERMINED) return halt("no-photos", null, "No access to photos");

        String stopped = store.meta("stop");
        if (stopped != null) {
            long until = parseLong(store.meta("stopUntil"));
            if ("storage-full".equals(stopped)) {
                if (!manual && device.now() < until) return still(stopped, until);
                // A read of the storage meter, never a write: still full, wait longer. (Can't tell: the next upload's creation will.)
                if (Boolean.FALSE.equals(server.room())) return halt(stopped, Policy.Outcome.STORAGE_FULL, store.meta("stopDetail"));
            } else if ("no-permission".equals(stopped)) {
                if (!manual && device.now() < until) return still(stopped, until);
            }
            store.meta("stop", null);
            store.meta("stopUntil", null);
        }

        discover();
        if (!device.onAllowedNetwork(settings.wifiOnly)) return finish("waiting", "wifi");

        List<Record> queue = new ArrayList<>();
        for (Record r : store.pending()) if (wanted(r)) queue.add(r);
        status.total = queue.size();
        if (queue.isEmpty()) return done();
        emit("uploading");

        Iterator<Record> next = queue.iterator();
        int workers = Math.max(1, Math.min(parallel, queue.size()));
        List<Thread> threads = new ArrayList<>();
        final RuntimeException[] crash = new RuntimeException[1];
        Runnable work = () -> {
            try {
                for (;;) {
                    Record r;
                    synchronized (next) {
                        if (stop != null || waiting != null || !next.hasNext()) return;
                        if (device.now() >= deadline) return;
                        if (!device.onAllowedNetwork(settings.wifiOnly)) { waiting = "wifi"; return; }
                        r = next.next();
                    }
                    backupOne(r);
                    Runnable hook = afterFile;
                    if (hook != null) hook.run();
                }
            } catch (RuntimeException e) {
                synchronized (crash) { if (crash[0] == null) crash[0] = e; }
            }
        };
        if (workers == 1) work.run();
        else {
            for (int i = 0; i < workers; i++) { Thread t = new Thread(work, "camera-backup-" + i); t.start(); threads.add(t); }
            for (Thread t : threads) {
                try { t.join(); } catch (InterruptedException e) { Thread.currentThread().interrupt(); break; }
            }
        }
        if (crash[0] != null) throw crash[0];
        if (stop == null) flush();
        if (succeeded) store.meta("stopAttempt", null);
        if (stop != null) return halt(stop.outcome.id, stop.outcome, stop.getMessage());
        if (waiting != null) return finish("waiting", waiting);
        for (Record r : store.pending()) if (wanted(r)) return finish("uploading", null);
        return done();
    }

    private boolean wanted(Record r) {
        return r.created >= settings.since && (settings.videos || !r.video);
    }

    /** The library's changes since the last run, as pending records. */
    private void discover() throws IOException {
        String scope = settings.scope();
        String cursor = scope.equals(store.meta("scope")) ? store.meta("cursor") : null;
        Library.Changes changes = library.changes(cursor);
        for (Asset a : changes.assets) {
            if (a.created < settings.since || (a.video && !settings.videos)) continue;
            Record r = store.get(a.key);
            if (r == null) store.put(new Record(a.key, a.name, a.created, a.size, a.sig, a.video));
            else if (r.sig == null || !r.sig.equals(a.sig)) {
                r.sig = a.sig;
                r.size = a.size;
                r.name = r.path == null ? a.name : r.name;
                r.state = Record.PENDING;
                r.fails = 0;
                store.put(r);
            }
        }
        store.meta("scope", scope);
        store.meta("cursor", changes.cursor);
    }

    /** One asset, start to its upload finished (written later, in a batch). */
    private void backupOne(Record r) {
        try (Source source = library.open(r.key)) {
            String fp = sha256(source);
            if (fp.equals(r.fp)) {
                // The same bytes as sent: touched on the phone, not changed.
                r.state = Record.DONE;
                r.location = null;
                r.sending = null;
                r.fails = 0;
                store.put(r);
                minus();
                return;
            }
            boolean fresh = r.fp == null;
            if (r.path == null) {
                String adopted = plan(r, source.size());
                if (adopted != null) {
                    r.path = adopted;
                    r.fp = fp;
                    r.state = Record.DONE;
                    store.put(r);
                    plus();
                    return;
                }
                store.put(r);
            }
            String upload = send(r, source, fp);
            Item item = new Item();
            item.record = r;
            item.upload = upload;
            item.fp = fp;
            item.fresh = fresh;
            boolean full;
            synchronized (written) { written.add(item); full = written.size() >= BATCH; }
            plus();
            if (full) flush();
        } catch (FileNotFoundException gone) {
            // Deleted on the phone before it went: forgotten here, never deleted in tavya.
            try {
                if (r.fp == null) store.remove(r.key);
                else { r.state = Record.DONE; store.put(r); }
            } catch (IOException ignored) { /* the next run sees it again */ }
            minus();
        } catch (NoSpace e) {
            stopWith(new Server.Answer(Policy.Outcome.TRANSIENT, 0, e.getMessage(), -1), "phone-full");
        } catch (Server.Answer a) {
            if (a.outcome == Policy.Outcome.ASSET_FAILED) failed(r);
            else if (a.outcome == Policy.Outcome.TRANSIENT) { synchronized (this) { if (waiting == null) waiting = "offline"; } }
            else stopWith(a, null);
        } catch (IOException e) {
            // The phone could not read it (an iCloud original that would not download, say).
            failed(r);
        }
    }

    private String phoneFull;

    private synchronized void stopWith(Server.Answer a, String reason) {
        if (stop != null) return;
        if (reason != null) phoneFull = reason;
        stop = a;
    }

    private void failed(Record r) {
        try {
            Record now = store.get(r.key);
            if (now == null) return;
            now.fails++;
            if (now.fails >= Policy.ASSET_TRIES) { now.state = Record.SKIPPED; synchronized (this) { status.skipped++; } }
            store.put(now);
        } catch (IOException ignored) { /* counted next time */ }
        minus();
    }

    /**
     * Its path: Camera/<YYYY>/<MM>/<name>, or the clash names when another file
     * has it. Returns a path when the file is already there (same name, same
     * size, not one this run chose: this phone's own before a reinstall).
     */
    private String plan(Record r, long size) throws Server.Answer {
        String folder = Names.folder(r.created, device.zone());
        synchronized (folders) {
            Map<String, Long> names = folders.get(folder);
            if (names == null) { names = new HashMap<>(server.list(folder)); folders.put(folder, names); }
            String name = Names.safe(r.name);
            for (String candidate : new String[] { name, Names.clash(name, r.key, false), Names.clash(name, r.key, true) }) {
                String path = folder + "/" + candidate;
                Long there = names.get(candidate);
                if (there == null) { names.put(candidate, size); reserved.add(path); r.path = path; return null; }
                if (there == size && !reserved.contains(path)) return path;
            }
        }
        throw new Server.Answer(Policy.Outcome.ASSET_FAILED, 409, "Every name for it is taken", -1);
    }

    /** Sends the asset as a resumable upload (resuming an open one): its upload id once tavya has every byte. */
    private String send(Record r, Source source, String fp) throws IOException {
        long size = source.size();
        long part = Policy.PART_MIN;
        int transients = 0, gones = 0;
        for (;;) {
            try {
                long offset;
                if (r.location != null && fp.equals(r.sending)) {
                    offset = server.offset(r.location);
                } else {
                    r.location = server.create(r.path, Names.safe(r.name), size);
                    r.sending = fp;
                    store.put(r);
                    offset = 0;
                }
                while (offset < size) {
                    long length = Math.min(part, size - offset);
                    long started = System.nanoTime();
                    try {
                        offset = server.patch(r.location, offset, source, length);
                    } catch (Server.Answer a) {
                        if (a.outcome == Policy.Outcome.RESYNC && a.offset >= 0) { offset = a.offset; continue; }
                        throw a;
                    }
                    part = Policy.nextPart(length, (System.nanoTime() - started) / 1_000_000);
                    transients = 0;
                }
                return Server.uploadId(r.location);
            } catch (Server.Answer a) {
                if (a.outcome == Policy.Outcome.GONE && ++gones <= 3) {
                    r.location = null;
                    r.sending = null;
                    store.put(r);
                    continue;
                }
                if (a.outcome == Policy.Outcome.TRANSIENT) {
                    if (killAfterDrop) throw new Killed();
                    if (++transients >= Policy.TRANSIENT_TRIES) throw a;
                    pause(Policy.backoffMs(Policy.Outcome.TRANSIENT, transients - 1));
                    continue;
                }
                throw a;
            }
        }
    }

    /** Writes what finished uploading: one files/changes batch. */
    private void flush() {
        synchronized (commitLock) {
            List<Item> items;
            synchronized (written) { items = new ArrayList<>(written); written.clear(); }
            if (items.isEmpty()) return;
            try {
                commit(items);
            } catch (Server.Answer a) {
                if (a.outcome == Policy.Outcome.TRANSIENT) { synchronized (this) { if (waiting == null) waiting = "offline"; } }
                else stopWith(a, null);
            } catch (IOException e) {
                synchronized (this) { if (waiting == null) waiting = "offline"; }
            }
        }
    }

    private void commit(List<Item> items) throws IOException {
        int transients = 0;
        for (;;) {
            Runnable hook = beforeCommit;
            if (hook != null) hook.run();
            List<Server.Write> writes = new ArrayList<>();
            for (Item i : items) writes.add(new Server.Write(i.record.path, i.upload, i.fresh));
            try {
                server.commit(writes);
                for (Item i : items) {
                    Record r = i.record;
                    r.state = Record.DONE;
                    r.fp = i.fp;
                    r.location = null;
                    r.sending = null;
                    r.fails = 0;
                    store.put(r);
                }
                succeeded = true;
                return;
            } catch (Server.Answer a) {
                if (a.outcome == Policy.Outcome.CLASH) {
                    // A name taken since it was listed (another device), or the data busy: look again.
                    if (!renameClashes(items)) {
                        if (++transients >= Policy.TRANSIENT_TRIES) throw a;
                        pause(Policy.backoffMs(Policy.Outcome.TRANSIENT, transients - 1));
                    }
                    continue;
                }
                if (a.outcome == Policy.Outcome.TRANSIENT) {
                    if (++transients >= Policy.TRANSIENT_TRIES) throw a;
                    pause(Policy.backoffMs(Policy.Outcome.TRANSIENT, transients - 1));
                    continue;
                }
                if (a.outcome == Policy.Outcome.ASSET_FAILED) {
                    // One of them is refused: write each alone, so only that one fails.
                    if (items.size() > 1) { for (Item i : items) { List<Item> one = new ArrayList<>(); one.add(i); commitAlone(one); } return; }
                    status.done--;
                    failed(items.get(0).record);
                    return;
                }
                throw a;
            }
        }
    }

    private void commitAlone(List<Item> one) throws IOException {
        commit(one);
    }

    /** Renames the new files whose names are now taken; false when none is (the data was busy). */
    private boolean renameClashes(List<Item> items) throws IOException {
        boolean renamed = false;
        synchronized (folders) {
            Map<String, Map<String, Long>> fresh = new HashMap<>();
            for (Item i : items) {
                if (!i.fresh) continue;
                String path = i.record.path;
                int slash = path.lastIndexOf('/');
                String folder = path.substring(0, slash), name = path.substring(slash + 1);
                Map<String, Long> names = fresh.get(folder);
                if (names == null) { names = new HashMap<>(server.list(folder)); fresh.put(folder, names); folders.put(folder, names); }
                if (!names.containsKey(name)) continue;
                String base = Names.safe(i.record.name);
                String shortName = Names.clash(base, i.record.key, false), longName = Names.clash(base, i.record.key, true);
                String next = name.equals(base) ? shortName : name.equals(shortName) ? longName : null;
                if (next == null || names.containsKey(next)) throw new Server.Answer(Policy.Outcome.ASSET_FAILED, 409, name + " is taken", -1);
                names.put(next, i.record.size);
                i.record.path = folder + "/" + next;
                store.put(i.record);
                renamed = true;
            }
        }
        return renamed;
    }

    private void pause(long ms) {
        try { device.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    private synchronized void plus() { status.done++; emit("uploading"); }

    private synchronized void minus() { status.total--; emit("uploading"); }

    private synchronized void emit(String state) {
        status.state = state;
        status.at = device.now();
        listener.status(status.copy());
    }

    private Status done() throws IOException {
        store.meta("stopAttempt", null);
        return finish("done", null);
    }

    private Status finish(String state, String reason) {
        status.state = state;
        status.reason = reason;
        status.at = device.now();
        listener.status(status.copy());
        return status.copy();
    }

    /** Stopped at its time already: nothing asked of tavya. */
    private Status still(String reason, long until) {
        status.state = "stopped";
        status.reason = reason;
        status.next = until;
        status.detail = store.meta("stopDetail");
        status.at = device.now();
        listener.status(status.copy());
        return status.copy();
    }

    /** Stops with `reason`; a full storage or lost access is looked at again after its doubling wait. */
    private Status halt(String reason, Policy.Outcome outcome, String detail) throws IOException {
        if (phoneFull != null) reason = phoneFull;
        String attempts = store.meta("stopAttempt");
        int attempt = attempts != null && attempts.startsWith(reason + ":") ? Integer.parseInt(attempts.substring(reason.length() + 1)) : 0;
        long next = outcome == Policy.Outcome.STORAGE_FULL || outcome == Policy.Outcome.NO_PERMISSION
            ? device.now() + Policy.backoffMs(outcome, attempt) : 0;
        store.meta("stop", reason);
        store.meta("stopUntil", String.valueOf(next));
        store.meta("stopDetail", detail);
        store.meta("stopAttempt", reason + ":" + (attempt + 1));
        status.state = "stopped";
        status.reason = reason;
        status.detail = detail;
        status.next = next;
        status.at = device.now();
        listener.status(status.copy());
        return status.copy();
    }

    private static long parseLong(String s) {
        try { return s == null ? 0 : Long.parseLong(s); } catch (NumberFormatException e) { return 0; }
    }

    static String sha256(Source source) throws IOException {
        MessageDigest digest;
        try { digest = MessageDigest.getInstance("SHA-256"); } catch (NoSuchAlgorithmException e) { throw new IOException(e); }
        byte[] buffer = new byte[64 * 1024];
        try (InputStream in = source.from(0)) {
            for (int n; (n = in.read(buffer)) > 0; ) digest.update(buffer, 0, n);
        }
        return Names.hex(digest.digest());
    }
}
