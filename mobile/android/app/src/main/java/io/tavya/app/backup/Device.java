package io.tavya.app.backup;

import java.util.TimeZone;

/** The phone around the engine: its clock and zone, its network, and waiting. */
public interface Device {
    long now();
    TimeZone zone();
    /** Whether uploads may go now: on Wi-Fi (an unmetered network) when `wifiOnly`. */
    boolean onAllowedNetwork(boolean wifiOnly);
    void sleep(long ms) throws InterruptedException;
}
