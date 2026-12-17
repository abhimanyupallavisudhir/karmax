package io.tavya.app.backup;

/**
 * Camera backup's settings on this device (wiki features/project-files §
 * Camera backup): remembered here only, never on tavya. `since` is the first
 * run's choice: 0 backs up the photos already on the phone, a time only those
 * taken from then on.
 */
public final class Settings {
    public boolean enabled;
    public String projectId;
    public String projectName;
    public String organizationId;
    /** Who turned it on (the console's user id): another person signing in turns it off. */
    public String owner;
    public boolean wifiOnly = true;
    public boolean videos = true;
    public long since;
    /** The device token's grant when it was turned on: a run as another grant (another person signed in) stops until the console says whose it is. */
    public String grant;
    /** Android: only the camera's folder (DCIM), not screenshots or messaging apps' media. */
    public boolean cameraOnly = true;

    public String toJson() {
        return "{\"enabled\":" + enabled + ",\"projectId\":" + Json.quote(projectId) + ",\"projectName\":" + Json.quote(projectName)
            + ",\"organizationId\":" + Json.quote(organizationId) + ",\"owner\":" + Json.quote(owner)
            + ",\"wifiOnly\":" + wifiOnly + ",\"videos\":" + videos + ",\"since\":" + since
            + ",\"grant\":" + Json.quote(grant) + ",\"cameraOnly\":" + cameraOnly + "}";
    }

    public static Settings fromJson(String json) {
        Settings s = new Settings();
        if (json == null || json.isEmpty()) return s;
        Object m;
        try { m = Json.parse(json); } catch (RuntimeException e) { return s; }
        s.enabled = Json.bool(m, "enabled", false);
        s.projectId = Json.str(m, "projectId");
        s.projectName = Json.str(m, "projectName");
        s.organizationId = Json.str(m, "organizationId");
        s.owner = Json.str(m, "owner");
        s.wifiOnly = Json.bool(m, "wifiOnly", true);
        s.videos = Json.bool(m, "videos", true);
        s.since = Json.num(m, "since", 0);
        s.grant = Json.str(m, "grant");
        s.cameraOnly = Json.bool(m, "cameraOnly", true);
        return s;
    }

    /** What decides which assets are wanted: a change re-reads the whole library once. */
    String scope() { return projectId + "|" + videos + "|" + since + "|" + cameraOnly; }
}
