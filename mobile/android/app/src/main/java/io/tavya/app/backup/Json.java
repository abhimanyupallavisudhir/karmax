package io.tavya.app.backup;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

/**
 * Just enough JSON for camera backup's records and tavya's answers: objects
 * (Map), arrays (List), strings, numbers (Long or Double), booleans and null.
 * Plain Java, so the engine runs off the phone too (org.json is Android's).
 */
public final class Json {

    private final String text;
    private int at;

    private Json(String text) { this.text = text; }

    /** The value `text` holds; IllegalArgumentException when it is not JSON. */
    public static Object parse(String text) {
        Json json = new Json(text);
        json.space();
        Object value = json.value();
        json.space();
        if (json.at != text.length()) throw new IllegalArgumentException("Trailing characters at " + json.at);
        return value;
    }

    /** `value` as a JSON string, quotes included. */
    public static String quote(String value) {
        if (value == null) return "null";
        StringBuilder out = new StringBuilder(value.length() + 2).append('"');
        for (int i = 0; i < value.length(); i++) {
            char c = value.charAt(i);
            switch (c) {
                case '"': out.append("\\\""); break;
                case '\\': out.append("\\\\"); break;
                case '\n': out.append("\\n"); break;
                case '\r': out.append("\\r"); break;
                case '\t': out.append("\\t"); break;
                default:
                    if (c < 0x20 || c == 0x2028 || c == 0x2029) out.append(String.format("\\u%04x", (int) c));
                    else out.append(c);
            }
        }
        return out.append('"').toString();
    }

    private Object value() {
        if (at >= text.length()) throw new IllegalArgumentException("Unexpected end");
        char c = text.charAt(at);
        if (c == '{') return object();
        if (c == '[') return array();
        if (c == '"') return string();
        if (text.startsWith("true", at)) { at += 4; return Boolean.TRUE; }
        if (text.startsWith("false", at)) { at += 5; return Boolean.FALSE; }
        if (text.startsWith("null", at)) { at += 4; return null; }
        return number();
    }

    private Map<String, Object> object() {
        Map<String, Object> map = new LinkedHashMap<>();
        at++;
        space();
        if (peek() == '}') { at++; return map; }
        for (;;) {
            space();
            if (peek() != '"') throw new IllegalArgumentException("Expected a key at " + at);
            String key = string();
            space();
            expect(':');
            space();
            map.put(key, value());
            space();
            char c = next();
            if (c == '}') return map;
            if (c != ',') throw new IllegalArgumentException("Expected , or } at " + (at - 1));
        }
    }

    private List<Object> array() {
        List<Object> list = new ArrayList<>();
        at++;
        space();
        if (peek() == ']') { at++; return list; }
        for (;;) {
            space();
            list.add(value());
            space();
            char c = next();
            if (c == ']') return list;
            if (c != ',') throw new IllegalArgumentException("Expected , or ] at " + (at - 1));
        }
    }

    private String string() {
        at++;
        StringBuilder out = new StringBuilder();
        for (;;) {
            char c = next();
            if (c == '"') return out.toString();
            if (c != '\\') { out.append(c); continue; }
            char e = next();
            switch (e) {
                case '"': case '\\': case '/': out.append(e); break;
                case 'b': out.append('\b'); break;
                case 'f': out.append('\f'); break;
                case 'n': out.append('\n'); break;
                case 'r': out.append('\r'); break;
                case 't': out.append('\t'); break;
                case 'u':
                    if (at + 4 > text.length()) throw new IllegalArgumentException("Bad escape");
                    out.append((char) Integer.parseInt(text.substring(at, at + 4), 16));
                    at += 4;
                    break;
                default: throw new IllegalArgumentException("Bad escape at " + at);
            }
        }
    }

    private Object number() {
        int start = at;
        while (at < text.length() && "+-0123456789.eE".indexOf(text.charAt(at)) >= 0) at++;
        String n = text.substring(start, at);
        if (n.isEmpty()) throw new IllegalArgumentException("Unexpected character at " + start);
        if (n.indexOf('.') < 0 && n.indexOf('e') < 0 && n.indexOf('E') < 0) {
            try { return Long.parseLong(n); } catch (NumberFormatException ignored) { /* too big: a double */ }
        }
        return Double.parseDouble(n);
    }

    private void space() { while (at < text.length() && Character.isWhitespace(text.charAt(at))) at++; }
    private char peek() { if (at >= text.length()) throw new IllegalArgumentException("Unexpected end"); return text.charAt(at); }
    private char next() { char c = peek(); at++; return c; }
    private void expect(char c) { if (next() != c) throw new IllegalArgumentException("Expected " + c + " at " + (at - 1)); }

    // Typed reads of a parsed object, tolerant of what is missing.

    public static String str(Object map, String key) {
        Object v = map instanceof Map ? ((Map<?, ?>) map).get(key) : null;
        return v instanceof String ? (String) v : null;
    }

    public static long num(Object map, String key, long fallback) {
        Object v = map instanceof Map ? ((Map<?, ?>) map).get(key) : null;
        return v instanceof Number ? ((Number) v).longValue() : fallback;
    }

    public static boolean bool(Object map, String key, boolean fallback) {
        Object v = map instanceof Map ? ((Map<?, ?>) map).get(key) : null;
        return v instanceof Boolean ? (Boolean) v : fallback;
    }
}
