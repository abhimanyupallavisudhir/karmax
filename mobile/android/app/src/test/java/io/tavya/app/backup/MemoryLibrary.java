package io.tavya.app.backup;

import java.io.ByteArrayInputStream;
import java.io.FileNotFoundException;
import java.io.InputStream;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/** A phone's photos in memory: assets with bytes, a change counter as the cursor. */
final class MemoryLibrary implements Library {

    static final class Item { Asset asset; byte[] bytes; long generation; }

    final Map<String, Item> items = new LinkedHashMap<>();
    Access access = Access.GRANTED;
    long generation = 0;
    int opened;

    synchronized MemoryLibrary put(String key, String name, long created, byte[] bytes, boolean video) {
        Item item = new Item();
        item.bytes = bytes;
        item.generation = ++generation;
        item.asset = new Asset(key, name, created, bytes.length, "g" + item.generation + ":" + bytes.length, video);
        items.put(key, item);
        return this;
    }

    synchronized void edit(String key, byte[] bytes) {
        Item old = items.get(key);
        put(key, old.asset.name, old.asset.created, bytes, old.asset.video);
    }

    synchronized void delete(String key) { items.remove(key); }

    @Override public synchronized Access access() { return access; }

    @Override
    public synchronized Changes changes(String cursor) {
        long since = cursor == null ? 0 : Long.parseLong(cursor);
        List<Asset> changed = new ArrayList<>();
        for (Item item : items.values()) if (item.generation > since) changed.add(item.asset);
        return new Changes(changed, String.valueOf(generation));
    }

    @Override
    public synchronized Source open(String key) throws FileNotFoundException {
        Item item = items.get(key);
        if (item == null) throw new FileNotFoundException(key);
        opened++;
        byte[] bytes = item.bytes;
        return new Source() {
            @Override public long size() { return bytes.length; }
            @Override public InputStream from(long offset) {
                return new ByteArrayInputStream(bytes, (int) offset, bytes.length - (int) offset);
            }
            @Override public void close() {}
        };
    }
}
