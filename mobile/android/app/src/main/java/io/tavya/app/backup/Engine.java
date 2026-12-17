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
 * 1. Stops first: a full storage is looked at again only after its wait (and
 *    only with a read of the storage meter); lost access after its wait; a
 *    sign-out until the app is signed in again; another person's sign-in until
 *    the console says whose backup this is; no photo access until given.
 * 2. Discover: the library's changes since the last cursor become pending
 *    records (a changed asset is pending again; `since` and Videos filter).
 *    Under limited access every run reads what is visible (photos chosen
 *    later did not change, so no cursor would show them).
 * 3. Upload, newest first, a few at a time: read the asset, compare its
 *    SHA-256 with what was sent (same bytes: nothing to do), name it once
 *    (Names; a file already there with the same size and SHA-256 is adopted),
 *    send it as a tus resumable upload (an open one resumes at tavya's
 *    offset), and write finished uploads in batches with one files/changes
 *    each (a new file with expect: null, an edited one as a new version).
 *    A write whose answer never came (the connection dropped, the app was
 *    killed) is checked at its destination before anything is sent or renamed:
 *    our own bytes there are adopted, so nothing is uploaded twice.
 *
 * A photo the phone cannot read (an iCloud original that did not download) is
 * tried again later with a growing wait, never skipped; one tavya refuses
 * three times is. Nothing here deletes in tavya. Until the deadline (a
 * background task's time), cancel() or a stop; what is left stays pending.
 */
public final class Engine {

    public interface Listener { void status(Status status); }

    /** Thrown by the test hooks: the "process" ends there. */
    public static final class Killed extends RuntimeException {
        Killed() { super("killed"); }
    }

    /** Files written per files/changes batch. */
    public static final int BATCH = 20;

    // Test hooks (tests only).
    static volatile boolean killAfterDrop;
    static volatile boolean killAfterCommit;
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
    private volatile String stopReason;
    private volatile String waiting;
    private volatile boolean cancelled;
    /** The run ended with files left in its queue (its deadline, cancel()): they go on the next run. */
    private volatile boolean cutShort;
    private boolean succeeded;

    /** A finished upload waiting to be written. */
    private static final class Item {
        Record record;
        String upload;
        String fp;
        long size;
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

    /** Stops between files (a background task's time is up, the job is stopped): what was sent is still written. */
    public void cancel() { cancelled = true; }

    /** One run until `deadline` (device time); `manual`: the person asked (a stop is looked at now). */
    public Status run(long deadline, boolean manual) throws IOException {
        status.at = device.now();
        status.skipped = store.count(Record.SKIPPED);
        if (!settings.enabled || settings.projectId == null) return finish("off", null);
        Access access = library.access();
        if (access == Access.DENIED || access == Access.UNDETERMINED) return halt("no-photos", null, "No access to photos");
        String account = server.account();
        if (settings.grant != null && account != null && !settings.grant.equals(account))
            return halt("other-account", null, "Someone else signed in on this phone");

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

        discover(access);
        if (!device.onAllowedNetwork(settings.wifiOnly)) return finish("waiting", "wifi");

        List<Record> queue = new ArrayList<>();
        long now = device.now();
        for (Record r : store.pending()) if (wanted(r) && r.retryAt <= now) queue.add(r);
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
                        if (cancelled || device.now() >= deadline) { cutShort = true; return; }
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
        if (stop != null) return halt(stopReason != null ? stopReason : stop.outcome.id, stop.outcome, stop.getMessage());
        if (waiting != null) return finish("waiting", waiting);
        if (cutShort) return finish("uploading", null);
        return done();
    }

    private boolean wanted(Record r) {
        return r.created >= settings.since && (settings.videos || !r.video);
    }

    /** The library's changes since the last run, as pending records. */
    private void discover(Access access) throws IOException {
        String scope = settings.scope();
        // Limited access: photos chosen later did not change, so only a full read finds them (a small set; records dedupe).
        String cursor = access == Access.LIMITED || !scope.equals(store.meta("scope")) ? null : store.meta("cursor");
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
                r.readFails = 0;
                r.retryAt = 0;
                store.put(r);
            }
        }
        store.meta("scope", scope);
        store.meta("cursor", changes.cursor);
    }

    /** One asset, start to its upload finished (written later, in a batch). */
    private void backupOne(Record r) {
        String fp;
        long size;
        Source source;
        try {
            source = library.open(r.key);
        } catch (FileNotFoundException gone) {
            forget(r);
            return;
        } catch (NoSpace e) {
            stopWith(new Server.Answer(Policy.Outcome.TRANSIENT, 0, e.getMessage(), -1), "phone-full");
            return;
        } catch (IOException e) {
            unreadable(r);
            return;
        }
        try (Source s = source) {
            try {
                fp = sha256(s);
                size = s.size();
            } catch (NoSpace e) {
                stopWith(new Server.Answer(Policy.Outcome.TRANSIENT, 0, e.getMessage(), -1), "phone-full");
                return;
            } catch (IOException e) {
                unreadable(r);
                return;
            }
            if (r.readFails > 0) { r.readFails = 0; r.retryAt = 0; }
            if (fp.equals(r.fp) && !r.committing) {
                // The same bytes as sent: touched on the phone, not changed.
                markDone(r, fp);
                minus();
                return;
            }
            // A write of this file was sent and its answer never seen: it may be there already.
            if (r.committing && r.path != null) {
                if (ours(r.path, size, fp)) { markDone(r, fp); plus(); return; }
                // Not there: the write was refused or never arrived. Its upload, if still open, is written again (HEAD says).
                r.committing = false;
                store.put(r);
            }
            boolean fresh = r.fp == null;
            if (r.path == null) {
                String adopted = plan(r, size, fp);
                if (adopted != null) {
                    r.path = adopted;
                    markDone(r, fp);
                    plus();
                    return;
                }
                store.put(r);
            }
            String upload = send(r, s, fp);
            Item item = new Item();
            item.record = r;
            item.upload = upload;
            item.fp = fp;
            item.size = size;
            item.fresh = fresh;
            boolean full;
            synchronized (written) { written.add(item); full = written.size() >= BATCH; }
            plus();
            if (full) flush();
        } catch (Server.Answer a) {
            if (a.outcome == Policy.Outcome.ASSET_FAILED) failed(r);
            else if (a.outcome == Policy.Outcome.TRANSIENT) { synchronized (this) { if (waiting == null) waiting = "offline"; } }
            else stopWith(a, null);
        } catch (IOException e) {
            // Writing the record failed (the phone's storage): the next run sees it again.
            synchronized (this) { if (waiting == null) waiting = "offline"; }
        }
    }

    /** Deleted on the phone before it went: forgotten here, never deleted in tavya. */
    private void forget(Record r) {
        try {
            if (r.fp == null) store.remove(r.key);
            else { Record now = store.get(r.key); if (now != null) { now.state = Record.DONE; store.put(now); } }
        } catch (IOException ignored) { /* the next run sees it again */ }
        minus();
    }

    /** The phone could not read it: tried again after 1 min, doubling to 6 h; never skipped for it. */
    private void unreadable(Record r) {
        try {
            Record now = store.get(r.key);
            if (now != null) {
                now.readFails++;
                now.retryAt = device.now() + Policy.readBackoffMs(now.readFails - 1);
                store.put(now);
            }
        } catch (IOException ignored) { /* tried again next run */ }
        minus();
    }

    private void markDone(Record r, String fp) throws IOException {
        r.state = Record.DONE;
        r.fp = fp;
        r.location = null;
        r.sending = null;
        r.fails = 0;
        r.committing = false;
        r.readFails = 0;
        r.retryAt = 0;
        store.put(r);
    }

    private synchronized void stopWith(Server.Answer a, String reason) {
        if (stop != null) return;
        stopReason = reason;
        stop = a;
    }

    private void failed(Record r) {
        try {
            Record now = store.get(r.key);
            if (now == null) return;
            now.fails++;
            now.committing = false;
            if (now.fails >= Policy.ASSET_TRIES) now.state = Record.SKIPPED;
            store.put(now);
        } catch (IOException ignored) { /* counted next time */ }
        minus();
    }

    /** Whether the file at `path` is these bytes: the same size in its folder's listing, then the same SHA-256. */
    private boolean ours(String path, long size, String fp) throws Server.Answer {
        int slash = path.lastIndexOf('/');
        Map<String, Long> names = server.list(path.substring(0, slash));
        Long there = names.get(path.substring(slash + 1));
        return there != null && there == size && fp.equals(server.hash(path));
    }

    /**
     * Its path: Camera/<YYYY>/<MM>/<name>, or the clash names when another file
     * has it. Returns a path when these very bytes are already there (the same
     * size and SHA-256: this phone's own before a reinstall).
     */
    private String plan(Record r, long size, String fp) throws Server.Answer {
        String folder = Names.folder(r.created, device.zone());
        synchronized (folders) {
            Map<String, Long> names = folders.get(folder);
            if (names == null) { names = new HashMap<>(server.list(folder)); folders.put(folder, names); }
            String name = Names.safe(r.name);
            for (String candidate : new String[] { name, Names.clash(name, r.key, false), Names.clash(name, r.key, true) }) {
                String path = folder + "/" + candidate;
                Long there = names.get(candidate);
                if (there == null) { names.put(candidate, size); reserved.add(path); r.path = path; return null; }
                if (there == size && !reserved.contains(path) && fp.equals(server.hash(path))) return path;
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

    private void commit(List<Item> start) throws IOException {
        List<Item> items = new ArrayList<>(start);
        int transients = 0;
        boolean sent = false;
        for (;;) {
            if (items.isEmpty()) return;
            Runnable hook = beforeCommit;
            if (hook != null) hook.run();
            List<Server.Write> writes = new ArrayList<>();
            for (Item i : items) {
                writes.add(new Server.Write(i.record.path, i.upload, i.fresh));
                // Kept before it is sent: if its answer is lost, the next try looks at the destination first.
                if (!i.record.committing) { i.record.committing = true; store.put(i.record); }
            }
            try {
                server.commit(writes);
                if (killAfterCommit) throw new Killed();
                for (Item i : items) markDone(i.record, i.fp);
                succeeded = true;
                return;
            } catch (Server.Answer a) {
                if (a.outcome == Policy.Outcome.TRANSIENT) {
                    // No answer: it may have been written. The next try's refusal is reconciled below.
                    sent = true;
                    if (++transients >= Policy.TRANSIENT_TRIES) throw a;
                    pause(Policy.backoffMs(Policy.Outcome.TRANSIENT, transients - 1));
                    continue;
                }
                if (a.outcome == Policy.Outcome.CLASH || a.outcome == Policy.Outcome.ASSET_FAILED) {
                    // Ours already there (a lost answer): adopted. Another file at a name: renamed, or that one file skipped.
                    int before = items.size();
                    boolean renamed = reconcile(items, sent);
                    if (items.size() < before || renamed) continue;
                    if (a.outcome == Policy.Outcome.CLASH) {
                        // Nothing there changed: the data was busy.
                        if (++transients >= Policy.TRANSIENT_TRIES) throw a;
                        pause(Policy.backoffMs(Policy.Outcome.TRANSIENT, transients - 1));
                        continue;
                    }
                    // A refusal of something in the batch: each alone, so only that one fails.
                    if (items.size() > 1) { for (Item i : new ArrayList<>(items)) { List<Item> one = new ArrayList<>(); one.add(i); commit(one); } return; }
                    synchronized (this) { status.done--; }
                    failed(items.get(0).record);
                    return;
                }
                throw a;
            }
        }
    }

    /**
     * Looks at each item's destination: our bytes there (its write went through
     * though the answer was lost) → done and out of the batch; another file at a
     * new file's name → renamed to its next clash name, or, with every name
     * taken, that one file failed and out of the batch. When the upload may be
     * used up (`maybeWritten`) and the file is not there, it is sent again on
     * the next run. True when something was renamed.
     */
    private boolean reconcile(List<Item> items, boolean maybeWritten) throws IOException {
        boolean renamed = false;
        synchronized (folders) {
            Map<String, Map<String, Long>> fresh = new HashMap<>();
            for (Iterator<Item> it = items.iterator(); it.hasNext(); ) {
                Item i = it.next();
                String path = i.record.path;
                int slash = path.lastIndexOf('/');
                String folder = path.substring(0, slash), name = path.substring(slash + 1);
                Map<String, Long> names = fresh.get(folder);
                if (names == null) { names = new HashMap<>(server.list(folder)); fresh.put(folder, names); folders.put(folder, names); }
                Long there = names.get(name);
                if (there != null && there == i.size && i.fp.equals(server.hash(path))) {
                    markDone(i.record, i.fp);
                    succeeded = true;
                    it.remove();
                    continue;
                }
                if (there != null && i.fresh) {
                    String base = Names.safe(i.record.name);
                    String shortName = Names.clash(base, i.record.key, false), longName = Names.clash(base, i.record.key, true);
                    String next = name.equals(base) ? shortName : name.equals(shortName) ? longName : null;
                    if (next == null || names.containsKey(next)) {
                        // Every name for it is taken: only this file waits (it is tried again on later runs).
                        it.remove();
                        i.record.committing = false;
                        store.put(i.record);
                        synchronized (this) { status.done--; }
                        failed(i.record);
                        continue;
                    }
                    names.put(next, i.size);
                    i.record.path = folder + "/" + next;
                    store.put(i.record);
                    renamed = true;
                    continue;
                }
                if (maybeWritten && there == null) {
                    // Neither written nor writable as it is (its upload used up or expired): sent again on the next run.
                    it.remove();
                    i.record.committing = false;
                    i.record.location = null;
                    i.record.sending = null;
                    store.put(i.record);
                    synchronized (this) { status.done--; }
                }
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
        synchronized (this) {
            status.state = state;
            status.reason = reason;
            status.at = device.now();
            status.skipped = store.count(Record.SKIPPED);
            status.unread = unreadCount();
        }
        listener.status(status.copy());
        return status.copy();
    }

    private int unreadCount() {
        int n = 0;
        for (Record r : store.pending()) if (r.readFails > 0) n++;
        return n;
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
        status.unread = unreadCount();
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
