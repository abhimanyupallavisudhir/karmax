import Foundation

/// Where a photo goes: Camera/<YYYY>/<MM>/<its own name> at the project's top
/// level, the month it was taken in the phone's zone. A name another file
/// already has takes a suffix from the asset itself, never from the order
/// things arrived in. The same rules as Android's Names.java.
public enum BackupNames {
    public static let maxBytes = 200
    public static let root = "Camera"

    public static func folder(_ createdMs: Int64, zone: TimeZone) -> String {
        // Gregorian whatever the phone's calendar (a Buddhist or Japanese one would name other years).
        var calendar = Calendar(identifier: .gregorian)
        calendar.timeZone = zone
        let parts = calendar.dateComponents([.year, .month], from: Date(timeIntervalSince1970: Double(createdMs) / 1000))
        return String(format: "%@/%04d/%02d", root, parts.year ?? 1970, parts.month ?? 1)
    }

    /// `name` as one safe file name: never a path, no control characters, NFC, at most maxBytes.
    public static func safe(_ name: String?) -> String {
        var out = String.UnicodeScalarView()
        for scalar in (name ?? "").precomposedStringWithCanonicalMapping.unicodeScalars {
            if scalar == "/" || scalar == "\\" { out.append("_") }
            else if scalar.value >= 0x20 && scalar.value != 0x7f { out.append(scalar) }
        }
        var s = String(out)
        while s.hasPrefix(" ") { s.removeFirst() }
        while s.hasSuffix(" ") { s.removeLast() }
        if s.isEmpty || s == "." || s == ".." { return "photo" }
        if s.utf8.count <= maxBytes { return s }
        let (base, ext) = split(s)
        return cut(base, max(1, maxBytes - ext.utf8.count)) + ext
    }

    /// `name` for the asset `key` when another file has it: "IMG_0001 (d9529d).HEIC" (12 hex digits when `longer`).
    public static func clash(_ name: String, key: String, longer: Bool) -> String {
        let hex = String(BackupSHA256.hex(Data(key.utf8)).prefix(longer ? 12 : 6))
        let (base, ext) = split(name)
        return "\(base) (\(hex))\(ext)"
    }

    /// The name before its extension, and the extension (with its dot; none for ".hidden").
    static func split(_ name: String) -> (String, String) {
        guard let dot = name.lastIndex(of: "."), dot != name.startIndex else { return (name, "") }
        return (String(name[..<dot]), String(name[dot...]))
    }

    private static func cut(_ s: String, _ bytes: Int) -> String {
        var out = String.UnicodeScalarView()
        var used = 0
        for scalar in s.unicodeScalars {
            let size = String(scalar).utf8.count
            if used + size > bytes { break }
            out.append(scalar)
            used += size
        }
        return String(out)
    }
}
