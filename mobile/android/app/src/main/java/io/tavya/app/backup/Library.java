package io.tavya.app.backup;

import java.io.IOException;
import java.util.List;

/** The phone's photos (MediaStore on Android, PhotoKit on iOS), as the engine sees them. */
public interface Library {

    final class Changes {
        public final List<Asset> assets;
        public final String cursor;
        public Changes(List<Asset> assets, String cursor) { this.assets = assets; this.cursor = cursor; }
    }

    Access access();

    /** Assets added or changed since `cursor` (null: every asset), and the cursor to ask from next time. */
    Changes changes(String cursor) throws IOException;

    /** The asset's bytes; java.io.FileNotFoundException when it is no longer on the phone. */
    Source open(String key) throws IOException;
}
