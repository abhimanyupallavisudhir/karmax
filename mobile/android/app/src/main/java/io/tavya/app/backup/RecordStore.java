package io.tavya.app.backup;

import java.io.BufferedReader;
import java.io.Closeable;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Writer;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;

/**
 * The per-device record of camera backup, one file per project: a journal of
 * JSON lines (a record as it is now, a removal, a meta value), read back into
 * memory on open. Every change is one appended line, flushed at once, so a
 * killed app loses at most the line it was writing (a torn last line is
 * skipped). Rewritten whole (temp file + rename) once history outweighs the
 * records.
 */
public final class RecordStore implements Closeable {

    private final File file;
    private final Map<String, Record> records = new HashMap<>();
    private final Map<String, String> meta = new HashMap<>();
    private Writer out;
    private int lines;

    public RecordStore(File file) throws IOException {
        this.file = file;
        File parent = file.getAbsoluteFile().getParentFile();
        if (parent != null) parent.mkdirs();
        if (file.exists()) read();
        if (lines > compactAt()) compact();
        else out = new OutputStreamWriter(new FileOutputStream(file, true), StandardCharsets.UTF_8);
        // A torn last line must not swallow the next one written.
        if (file.length() > 0 && !endsWithNewline()) { out.write('\n'); out.flush(); }
    }

    private void read() throws IOException {
        try (BufferedReader in = new BufferedReader(new InputStreamReader(new FileInputStream(file), StandardCharsets.UTF_8))) {
            for (String line; (line = in.readLine()) != null; ) {
                lines++;
                Object parsed;
                try { parsed = Json.parse(line); } catch (RuntimeException torn) { continue; }
                if (!(parsed instanceof Map)) continue;
                Map<?, ?> m = (Map<?, ?>) parsed;
                String name = Json.str(m, "m");
                if (name != null) { meta.put(name, Json.str(m, "v")); continue; }
                String key = Json.str(m, "k");
                if (key == null) continue;
                if (Json.num(m, "x", 0) == 1) records.remove(key);
                else records.put(key, Record.fromJson(m));
            }
        }
    }

    private boolean endsWithNewline() throws IOException {
        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(file, "r")) {
            raf.seek(file.length() - 1);
            return raf.read() == '\n';
        }
    }

    private int compactAt() { return 2 * (records.size() + meta.size()) + 1000; }

    public synchronized Record get(String key) {
        Record r = records.get(key);
        return r == null ? null : r.copy();
    }

    public synchronized void put(Record record) throws IOException {
        records.put(record.key, record.copy());
        append(record.toJson());
    }

    public synchronized void remove(String key) throws IOException {
        if (records.remove(key) != null) append("{\"k\":" + Json.quote(key) + ",\"x\":1}");
    }

    public synchronized String meta(String name) { return meta.get(name); }

    public synchronized void meta(String name, String value) throws IOException {
        if (value == null ? !meta.containsKey(name) : value.equals(meta.get(name))) return;
        if (value == null) meta.remove(name); else meta.put(name, value);
        append("{\"m\":" + Json.quote(name) + ",\"v\":" + Json.quote(value) + "}");
    }

    public synchronized int size() { return records.size(); }

    /** What is still to back up, newest first. */
    public synchronized List<Record> pending() {
        List<Record> out = new ArrayList<>();
        for (Record r : records.values()) if (Record.PENDING.equals(r.state)) out.add(r.copy());
        out.sort(Comparator.comparingLong((Record r) -> r.created).reversed().thenComparing(r -> r.key));
        return out;
    }

    public synchronized int count(String state) {
        int n = 0;
        for (Record r : records.values()) if (state.equals(r.state)) n++;
        return n;
    }

    private void append(String line) throws IOException {
        out.write(line);
        out.write('\n');
        out.flush();
        if (++lines > compactAt()) compact();
    }

    private void compact() throws IOException {
        if (out != null) out.close();
        File temp = new File(file.getPath() + ".tmp");
        try (FileOutputStream stream = new FileOutputStream(temp); Writer w = new OutputStreamWriter(stream, StandardCharsets.UTF_8)) {
            for (Map.Entry<String, String> m : meta.entrySet())
                w.write("{\"m\":" + Json.quote(m.getKey()) + ",\"v\":" + Json.quote(m.getValue()) + "}\n");
            for (Record r : records.values()) { w.write(r.toJson()); w.write('\n'); }
            w.flush();
            stream.getFD().sync();
        }
        if (!temp.renameTo(file)) throw new IOException("Could not replace " + file);
        lines = records.size() + meta.size();
        out = new OutputStreamWriter(new FileOutputStream(file, true), StandardCharsets.UTF_8);
    }

    @Override
    public synchronized void close() throws IOException {
        if (out != null) out.close();
        out = null;
    }
}
