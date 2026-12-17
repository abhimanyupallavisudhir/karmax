package io.tavya.app.backup;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;

/** An asset's bytes as they are (the original), readable from any offset, so a part resumes where tavya stopped. */
public interface Source extends Closeable {
    long size();
    InputStream from(long offset) throws IOException;
}
