package io.tavya.app.backup;

import java.io.IOException;

/** The phone is signed out of tavya (no device token, or it was revoked). */
public final class SignedOut extends IOException {
    public SignedOut(String message) { super(message); }
}
