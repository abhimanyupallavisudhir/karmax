package io.tavya.app.backup;

import java.io.IOException;

/** The signed-in person's access token (the app's device token, refreshed one at a time: TavyaServer). */
public interface Tokens {
    /** A current access token; SignedOut when the phone is signed out. */
    String token() throws IOException;
    /** The token was refused: the next token() refreshes. */
    void forget();
    /** Which sign-in this is (the device token's grant), or null when unknown. */
    default String account() { return null; }
}
