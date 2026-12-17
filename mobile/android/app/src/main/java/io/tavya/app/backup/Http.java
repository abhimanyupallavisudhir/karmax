package io.tavya.app.backup;

import java.io.IOException;

/** Sends one request; an IOException when no answer came (a drop, no network). */
public interface Http {
    Response send(Request request) throws IOException;
}
