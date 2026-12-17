package io.tavya.app.backup;

import java.io.IOException;

/** The phone has no room to read a photo out (an export on iOS): backup stops as phone-full. */
public final class NoSpace extends IOException {
    public NoSpace(String message) { super(message); }
}
