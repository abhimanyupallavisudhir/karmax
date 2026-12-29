// tavya-screen: the Mac's screen for agents (wiki features/person-computer-use § Mac). The tavya app starts it
// (desktop/src/screen/mac.cjs) and speaks JSON lines with it on stdin/stdout; a frame's pixels follow its line as
// `bytes` raw bytes. It only does what it is told, one request at a time: every rule (which window an agent may use,
// password fields, the person's pause and Esc) is the app's (desktop/src/screen/controller.cjs).
//
//   pixels   ScreenCaptureKit (macOS 14+), the main display at its size in points, BGRA;
//   windows  CGWindowList (front to back here, sent bottom to top), each with its app's bundle id;
//   focus    Accessibility: the focused app, its focused window and element and its frame (a secure text field is a password),
//            and the app under a point (what a click there reaches);
//   input    CGEvent posted at the HID level, every event marked (eventSourceUserData) so the tap below knows its own;
//   person   an event tap on its own thread: any unmarked mouse or key event is the person's (`input`), Esc `escape`;
//            the tap only raises a flag, told on a queue of its own (it never waits on the pipe). `secure-on`/`-off`:
//            secure keyboard entry, which hides keys (Esc too) from taps.
//
// macOS asks the person for Screen Recording and Accessibility once, for the app that started this helper (it is
// the "responsible" process), so the grant reads "tavya". Nothing is written to disk.
import AppKit
import ApplicationServices
import Carbon.HIToolbox
import CoreGraphics
import Foundation
import ScreenCaptureKit

/// Every event this helper posts carries this (ASCII "tavya").
let MARK: Int64 = 0x74_61_76_79_61
let appPid: pid_t = CommandLine.arguments.count > 1 ? pid_t(CommandLine.arguments[1]) ?? getppid() : getppid()

// ── Output ────────────────────────────────────────────────────────────────

let writeLock = NSLock()
func send(_ object: [String: Any], bytes: Data? = nil) {
    var object = object
    if let bytes { object["bytes"] = bytes.count }
    guard var line = try? JSONSerialization.data(withJSONObject: object) else { return }
    line.append(0x0A)
    writeLock.lock()
    defer { writeLock.unlock() }
    FileHandle.standardOutput.write(line)
    if let bytes { FileHandle.standardOutput.write(bytes) }
}

struct Failure: Error, CustomStringConvertible { let description: String }

// ── Processes ─────────────────────────────────────────────────────────────

func parentOf(_ pid: pid_t) -> pid_t {
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    guard sysctl(&mib, 4, &info, &size, nil, 0) == 0, size > 0 else { return 0 }
    return info.kp_eproc.e_ppid
}

/// The app's own process or one it started (its renderers, tavya's browser).
func isOwn(_ pid: pid_t) -> Bool {
    var at = pid
    for _ in 0..<32 {
        if at == appPid { return true }
        if at <= 1 { return false }
        at = parentOf(at)
    }
    return false
}

var apps: [pid_t: [String: Any]] = [:]
func appInfo(_ pid: pid_t) -> [String: Any] {
    if let known = apps[pid] { return known }
    let app = NSRunningApplication(processIdentifier: pid)
    let info: [String: Any] = [
        "bundle": app?.bundleIdentifier ?? "",
        "exe": app?.executableURL?.lastPathComponent ?? "",
        "name": app?.localizedName ?? "",
        "own": isOwn(pid),
    ]
    if app != nil { apps[pid] = info }
    return info
}

// ── Windows ───────────────────────────────────────────────────────────────

func rectJSON(_ r: CGRect) -> [String: Any] {
    ["x": Int(r.origin.x.rounded()), "y": Int(r.origin.y.rounded()), "width": Int(r.width.rounded()), "height": Int(r.height.rounded())]
}

func windowList() -> [[String: Any]] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] else { return [] }
    var out: [[String: Any]] = []
    for info in list {
        guard let pid = info[kCGWindowOwnerPID as String] as? Int32,
              let number = info[kCGWindowNumber as String] as? Int,
              let bounds = info[kCGWindowBounds as String] as? NSDictionary,
              let rect = CGRect(dictionaryRepresentation: bounds) else { continue }
        let alpha = info[kCGWindowAlpha as String] as? Double ?? 1
        if alpha <= 0.01 || rect.width <= 1 || rect.height <= 1 { continue }
        var window = appInfo(pid)
        window["id"] = number
        window["pid"] = pid
        window["layer"] = info[kCGWindowLayer as String] as? Int ?? 0
        window["rect"] = rectJSON(rect)
        window["title"] = info[kCGWindowName as String] as? String ?? ""
        window["owner"] = info[kCGWindowOwnerName as String] as? String ?? ""
        out.append(window)
    }
    return out.reversed()
}

func frontApp() -> [String: Any] {
    guard let app = NSWorkspace.shared.menuBarOwningApplication ?? NSWorkspace.shared.frontmostApplication else { return [:] }
    var info = appInfo(app.processIdentifier)
    info["pid"] = app.processIdentifier
    return info
}

// ── Focus (Accessibility) ─────────────────────────────────────────────────

let systemWide: AXUIElement = {
    let element = AXUIElementCreateSystemWide()
    AXUIElementSetMessagingTimeout(element, 1.0)
    return element
}()

func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success ? value : nil
}

func axRect(_ element: AXUIElement) -> CGRect? {
    guard let p = attribute(element, kAXPositionAttribute), let s = attribute(element, kAXSizeAttribute),
          CFGetTypeID(p) == AXValueGetTypeID(), CFGetTypeID(s) == AXValueGetTypeID() else { return nil }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &point), AXValueGetValue(s as! AXValue, .cgSize, &size) else { return nil }
    return CGRect(origin: point, size: size)
}

var manualAccessibility = Set<pid_t>()
func focused() -> [String: Any] {
    var out: [String: Any] = ["secure": IsSecureEventInputEnabled()]
    guard let value = attribute(systemWide, kAXFocusedApplicationAttribute), CFGetTypeID(value) == AXUIElementGetTypeID() else { return out }
    let app = value as! AXUIElement
    AXUIElementSetMessagingTimeout(app, 1.0)
    var pid: pid_t = 0
    AXUIElementGetPid(app, &pid)
    out["pid"] = pid
    // Chromium and Electron apps build their accessibility tree only when asked: without it no password field is seen.
    if !manualAccessibility.contains(pid) {
        manualAccessibility.insert(pid)
        AXUIElementSetAttributeValue(app, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    }
    if let w = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(w) == AXUIElementGetTypeID() {
        let window = w as! AXUIElement
        if let rect = axRect(window) { out["rect"] = rectJSON(rect) }
        out["title"] = attribute(window, kAXTitleAttribute) as? String ?? ""
    }
    if let e = attribute(app, kAXFocusedUIElementAttribute), CFGetTypeID(e) == AXUIElementGetTypeID() {
        let element = e as! AXUIElement
        out["role"] = attribute(element, kAXRoleAttribute) as? String ?? ""
        out["subrole"] = attribute(element, kAXSubroleAttribute) as? String ?? ""
        // Where the field is (a filled password stays painted over in agents' screenshots, whatever it shows).
        if let rect = axRect(element) { out["elementRect"] = rectJSON(rect) }
    }
    return out
}

/// The app whose element is under a screen point: the one a click there reaches (the window server's own hit test,
/// through windows that let clicks pass, such as the Dock's full-screen backdrop).
func appAt(_ point: CGPoint) -> [String: Any] {
    var element: AXUIElement?
    guard AXUIElementCopyElementAtPosition(systemWide, Float(point.x), Float(point.y), &element) == .success, let element else { return [:] }
    var pid: pid_t = 0
    guard AXUIElementGetPid(element, &pid) == .success, pid > 0 else { return [:] }
    var info = appInfo(pid)
    info["pid"] = pid
    return info
}

// ── Pixels (ScreenCaptureKit) ─────────────────────────────────────────────

func capture(_ done: @escaping (Result<(Int, Int, Data), Error>) -> Void) {
    SCShareableContent.getExcludingDesktopWindows(false, onScreenWindowsOnly: true) { content, error in
        guard let content else { return done(.failure(error ?? (Failure(description: "no screen to capture") as Error))) }
        let main = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == main }) ?? content.displays.first else {
            return done(.failure(Failure(description: "no display")))
        }
        let filter = SCContentFilter(display: display, excludingWindows: [])
        let config = SCStreamConfiguration()
        // Points, not Retina pixels: the same coordinates as the windows and the pointer.
        let bounds = CGDisplayBounds(display.displayID)
        config.width = Int(bounds.width)
        config.height = Int(bounds.height)
        config.pixelFormat = kCVPixelFormatType_32BGRA
        config.showsCursor = false
        SCScreenshotManager.captureImage(contentFilter: filter, configuration: config) { image, error in
            guard let image else { return done(.failure(error ?? (Failure(description: "the capture returned no image") as Error))) }
            let width = image.width, height = image.height
            var data = Data(count: width * height * 4)
            let drawn: Bool = data.withUnsafeMutableBytes { raw in
                guard let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                              space: CGColorSpaceCreateDeviceRGB(),
                                              bitmapInfo: CGImageAlphaInfo.noneSkipFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) else { return false }
                context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
                return true
            }
            if !drawn { return done(.failure(Failure(description: "could not read the capture"))) }
            done(.success((width, height, data)))
        }
    }
}

// ── Input ─────────────────────────────────────────────────────────────────

let source: CGEventSource? = {
    let s = CGEventSource(stateID: .hidSystemState)
    s?.userData = MARK
    return s
}()

func post(_ event: CGEvent?) {
    guard let event else { return }
    event.setIntegerValueField(.eventSourceUserData, value: MARK)
    event.post(tap: .cghidEventTap)
}

var held: CGMouseButton?
func pointer() -> CGPoint { CGEvent(source: nil)?.location ?? .zero }

func move(_ p: CGPoint) {
    let type: CGEventType
    switch held {
    case .some(.left): type = .leftMouseDragged
    case .some(.right): type = .rightMouseDragged
    case .some: type = .otherMouseDragged
    case .none: type = .mouseMoved
    }
    post(CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: p, mouseButton: held ?? .left))
}

func button(_ name: String, down: Bool, clicks: Int) throws {
    let b: CGMouseButton
    let type: CGEventType
    switch name {
    case "left": b = .left; type = down ? .leftMouseDown : .leftMouseUp
    case "right": b = .right; type = down ? .rightMouseDown : .rightMouseUp
    case "middle": b = .center; type = down ? .otherMouseDown : .otherMouseUp
    default: throw Failure(description: "no button \(name)")
    }
    let event = CGEvent(mouseEventSource: source, mouseType: type, mouseCursorPosition: pointer(), mouseButton: b)
    event?.setIntegerValueField(.mouseEventClickState, value: Int64(max(1, clicks)))
    held = down ? b : nil
    post(event)
}

func wheel(_ direction: String, _ clicks: Int) {
    // One notch of a mouse wheel: three lines, as on Linux.
    let lines = Int32(3)
    for _ in 0..<clicks {
        let dy: Int32 = direction == "up" ? lines : direction == "down" ? -lines : 0
        let dx: Int32 = direction == "left" ? lines : direction == "right" ? -lines : 0
        post(CGEvent(scrollWheelEvent2Source: source, units: .line, wheelCount: 2, wheel1: dy, wheel2: dx, wheel3: 0))
    }
}

// Keys: X keysyms (desktop/src/screen/keys.cjs) → Mac virtual key codes.
let MODIFIER_KEYS: [Int: (CGKeyCode, CGEventFlags)] = [
    0xFFE3: (CGKeyCode(kVK_Control), .maskControl), 0xFFE1: (CGKeyCode(kVK_Shift), .maskShift),
    0xFFE9: (CGKeyCode(kVK_Option), .maskAlternate), 0xFE03: (CGKeyCode(kVK_RightOption), .maskAlternate),
    0xFFEB: (CGKeyCode(kVK_Command), .maskCommand),
]
let NAMED_KEYS: [Int: Int] = [
    0xFF0D: kVK_Return, 0xFF09: kVK_Tab, 0x20: kVK_Space, 0xFF08: kVK_Delete, 0xFF1B: kVK_Escape, 0xFFFF: kVK_ForwardDelete,
    0xFF63: kVK_Help, 0xFF50: kVK_Home, 0xFF57: kVK_End, 0xFF55: kVK_PageUp, 0xFF56: kVK_PageDown,
    0xFF51: kVK_LeftArrow, 0xFF53: kVK_RightArrow, 0xFF52: kVK_UpArrow, 0xFF54: kVK_DownArrow, 0xFFE5: kVK_CapsLock,
    0xFFBE: kVK_F1, 0xFFBF: kVK_F2, 0xFFC0: kVK_F3, 0xFFC1: kVK_F4, 0xFFC2: kVK_F5, 0xFFC3: kVK_F6, 0xFFC4: kVK_F7,
    0xFFC5: kVK_F8, 0xFFC6: kVK_F9, 0xFFC7: kVK_F10, 0xFFC8: kVK_F11, 0xFFC9: kVK_F12, 0xFFCA: kVK_F13, 0xFFCB: kVK_F14,
    0xFFCC: kVK_F15, 0xFFCD: kVK_F16, 0xFFCE: kVK_F17, 0xFFCF: kVK_F18, 0xFFD0: kVK_F19, 0xFFD1: kVK_F20,
]
/// The numeric keypad: never the key for a digit or sign (the main row's is).
let KEYPAD: Set<Int> = [65, 67, 69, 71, 75, 76, 78, 81, 82, 83, 84, 85, 86, 87, 88, 89, 91, 92]

/// The person's keyboard layout, read again for each action (they may switch it): character → key and modifiers.
func layoutKeys() -> [String: (CGKeyCode, CGEventFlags)] {
    guard let input = TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
          let pointer = TISGetInputSourceProperty(input, kTISPropertyUnicodeKeyLayoutData) else { return [:] }
    let data = Unmanaged<CFData>.fromOpaque(pointer).takeUnretainedValue() as Data
    var map: [String: (CGKeyCode, CGEventFlags)] = [:]
    let states: [(UInt32, CGEventFlags)] = [(0, []), (UInt32(shiftKey >> 8), .maskShift), (UInt32(optionKey >> 8), .maskAlternate),
                                             (UInt32((shiftKey | optionKey) >> 8), [.maskShift, .maskAlternate])]
    data.withUnsafeBytes { raw in
        guard let layout = raw.baseAddress?.assumingMemoryBound(to: UCKeyboardLayout.self) else { return }
        for (modifiers, flags) in states {
            for code in 0..<128 where !KEYPAD.contains(code) {
                var dead: UInt32 = 0
                var length = 0
                var chars = [UniChar](repeating: 0, count: 4)
                let status = UCKeyTranslate(layout, UInt16(code), UInt16(kUCKeyActionDown), modifiers, UInt32(LMGetKbdType()),
                                            OptionBits(kUCKeyTranslateNoDeadKeysMask), &dead, 4, &length, &chars)
                guard status == 0, length > 0 else { continue }
                let s = String(utf16CodeUnits: chars, count: length)
                if map[s] == nil { map[s] = (CGKeyCode(code), flags) }
            }
        }
    }
    return map
}

func keysymChar(_ sym: Int) -> String? {
    let cp = sym >= 0x0100_0000 ? sym - 0x0100_0000 : sym < 0x100 ? sym : -1
    guard cp >= 0x20, let scalar = Unicode.Scalar(UInt32(cp)) else { return nil }
    return String(Character(scalar))
}

func tapKey(_ code: CGKeyCode, flags: CGEventFlags, text: String? = nil) {
    for down in [true, false] {
        let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: down)
        event?.flags = flags
        if let text {
            let units = Array(text.utf16)
            event?.keyboardSetUnicodeString(stringLength: units.count, unicodeString: units)
        }
        post(event)
    }
}

/// A chord: modifiers held, the key tapped, released in reverse.
func chord(_ syms: [Int]) throws {
    let layout = layoutKeys()
    var mods: [(CGKeyCode, CGEventFlags)] = []
    var key: (CGKeyCode, CGEventFlags)?
    for sym in syms {
        if let m = MODIFIER_KEYS[sym] { mods.append(m); continue }
        if let named = NAMED_KEYS[sym] { key = (CGKeyCode(named), []); continue }
        guard let ch = keysymChar(sym) else { throw Failure(description: "no key for keysym \(sym)") }
        // A chord names the key, not the character: cmd+a is the key that types a, without its shift.
        guard let hit = layout[ch] ?? layout[ch.lowercased()] else { throw Failure(description: "no key types \(ch) on this keyboard layout") }
        key = hit
    }
    var flags: CGEventFlags = []
    for (code, flag) in mods {
        flags.insert(flag)
        let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: true)
        event?.flags = flags
        post(event)
    }
    if let key { tapKey(key.0, flags: flags.union(key.1)) }
    for (code, flag) in mods.reversed() {
        flags.remove(flag)
        let event = CGEvent(keyboardEventSource: source, virtualKey: code, keyDown: false)
        event?.flags = flags
        post(event)
    }
}

/// One character: its own key where the layout has one (apps that read keys see the right one), and always its text,
/// so a character the layout lacks (é on a US keyboard) arrives as itself.
func typeChar(_ ch: String, layout: [String: (CGKeyCode, CGEventFlags)]) {
    if ch == "\n" || ch == "\r" { return tapKey(CGKeyCode(kVK_Return), flags: []) }
    if ch == "\t" { return tapKey(CGKeyCode(kVK_Tab), flags: []) }
    if let hit = layout[ch] { return tapKey(hit.0, flags: hit.1, text: ch) }
    tapKey(0, flags: [], text: ch)
}

// ── The person's own input ────────────────────────────────────────────────

var tap: CFMachPort?
var lastTold = 0.0
// The tap only flags what it saw; this queue tells the app. The tap is active, so the person's own mouse and keys wait
// for it: had it written to the pipe itself, a frame being written (5 MB) or an app slow to read would hold up every
// event on the computer until macOS timed the tap out. `or` never blocks, and flags raised meanwhile coalesce.
let PERSON_INPUT: UInt = 1, PERSON_ESCAPE: UInt = 2
let notices = DispatchQueue(label: "tavya-screen notices")
let personSaw: DispatchSourceUserDataOr = {
    let source = DispatchSource.makeUserDataOrSource(queue: notices)
    source.setEventHandler {
        let seen = source.data
        if seen & PERSON_ESCAPE != 0 { send(["event": "escape"]) }
        if seen & PERSON_INPUT != 0 { send(["event": "input"]) }
    }
    source.activate()
    return source
}()
let tapCallback: CGEventTapCallBack = { _, type, event, _ in
    if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
        if let tap { CGEvent.tapEnable(tap: tap, enable: true) }
        return Unmanaged.passUnretained(event)
    }
    let ours = event.getIntegerValueField(.eventSourceUserData) == MARK
        || pid_t(event.getIntegerValueField(.eventSourceUnixProcessID)) == getpid()
    if !ours {
        if type == .keyDown && event.getIntegerValueField(.keyboardEventKeycode) == Int64(kVK_Escape) {
            personSaw.or(data: PERSON_ESCAPE)
        }
        let now = Date().timeIntervalSince1970
        if now - lastTold > 0.1 { lastTold = now; personSaw.or(data: PERSON_INPUT) }
    }
    return Unmanaged.passUnretained(event)
}

// While an app holds secure keyboard entry (a password field, Terminal's Secure Keyboard Entry), macOS keeps key
// events from every tap: the person's Esc cannot reach tavya then (their mouse still can). The app is told, so the pill
// can say so.
var secureTold: Bool?
var secureTimer: DispatchSourceTimer?
func watchSecureInput() {
    let timer = DispatchSource.makeTimerSource(queue: .main)
    timer.schedule(deadline: .now(), repeating: .milliseconds(500))
    timer.setEventHandler {
        let on = IsSecureEventInputEnabled()
        if on != secureTold { secureTold = on; send(["event": on ? "secure-on" : "secure-off"]) }
    }
    timer.activate()
    secureTimer = timer
}

func watch() throws {
    if tap != nil { return }
    let types: [CGEventType] = [.mouseMoved, .leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .otherMouseDown, .otherMouseUp,
                                .leftMouseDragged, .rightMouseDragged, .otherMouseDragged, .scrollWheel, .keyDown, .keyUp, .flagsChanged]
    let mask = types.reduce(CGEventMask(0)) { $0 | (CGEventMask(1) << CGEventMask($1.rawValue)) }
    // An active tap (it changes nothing) needs Accessibility, which input needs anyway; a listen-only one would need
    // Input Monitoring too. It runs on a thread of its own, so a slow request never holds up the person's input.
    guard let port = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .headInsertEventTap, options: .defaultTap,
                                       eventsOfInterest: mask, callback: tapCallback, userInfo: nil) else {
        throw Failure(description: "could not watch the keyboard and mouse (Accessibility)")
    }
    tap = port
    let thread = Thread {
        let loopSource = CFMachPortCreateRunLoopSource(nil, port, 0)
        CFRunLoopAddSource(CFRunLoopGetCurrent(), loopSource, .commonModes)
        CGEvent.tapEnable(tap: port, enable: true)
        CFRunLoopRun()
    }
    thread.name = "tavya-screen tap"
    thread.start()
    watchSecureInput()
}

// ── Requests ──────────────────────────────────────────────────────────────

func permissions() -> [String: Any] {
    ["screen": CGPreflightScreenCaptureAccess(), "accessibility": AXIsProcessTrusted()]
}

func number(_ value: Any?) -> Double? { (value as? NSNumber)?.doubleValue }

func handle(_ message: [String: Any]) {
    let id = message["id"] as? Int ?? 0
    func ok(_ result: [String: Any] = [:], bytes: Data? = nil) {
        var result = result
        result["id"] = id
        result["ok"] = true
        send(result, bytes: bytes)
    }
    func fail(_ error: Any) { send(["id": id, "ok": false, "error": "\(error)"]) }
    do {
        switch message["op"] as? String ?? "" {
        case "hello":
            let v = ProcessInfo.processInfo.operatingSystemVersion
            var out = permissions()
            out["macos"] = "\(v.majorVersion).\(v.minorVersion)"
            out["pid"] = getpid()
            ok(out)
        case "request":
            // Each shows macOS's own prompt (once) naming the app; the person allows it in System Settings.
            if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
            _ = AXIsProcessTrustedWithOptions(["AXTrustedCheckOptionPrompt": true] as CFDictionary)
            ok(permissions())
        case "size":
            let b = CGDisplayBounds(CGMainDisplayID())
            ok(["width": Int(b.width), "height": Int(b.height)])
        case "frame":
            capture { result in
                switch result {
                case let .success((width, height, data)): ok(["width": width, "height": height], bytes: data)
                case let .failure(error): fail(error.localizedDescription)
                }
            }
        case "windows":
            apps.removeAll(keepingCapacity: true)
            ok(["windows": windowList(), "front": frontApp()])
        case "focused":
            ok(focused())
        case "at":
            guard let x = number(message["x"]), let y = number(message["y"]) else { throw Failure(description: "at needs x and y") }
            ok(appAt(CGPoint(x: x, y: y)))
        case "move":
            guard let x = number(message["x"]), let y = number(message["y"]) else { throw Failure(description: "move needs x and y") }
            move(CGPoint(x: x, y: y))
            ok()
        case "button":
            try button(message["button"] as? String ?? "", down: message["down"] as? Bool ?? false, clicks: message["clicks"] as? Int ?? 1)
            ok()
        case "wheel":
            wheel(message["direction"] as? String ?? "down", max(1, message["clicks"] as? Int ?? 1))
            ok()
        case "chord":
            try chord((message["keysyms"] as? [NSNumber] ?? []).map { $0.intValue })
            ok()
        case "type":
            let layout = layoutKeys()
            for ch in message["text"] as? String ?? "" { typeChar(String(ch), layout: layout) }
            ok()
        case "watch":
            try watch()
            ok()
        case let op:
            throw Failure(description: "unknown op \(op)")
        }
    } catch {
        fail(error)
    }
}

// Requests are read on a thread of their own and handled on the main one, in order (the keyboard layout APIs must be
// called there). The app closing stdin (it quit, or turned the screen off) ends the helper.
Thread {
    while let line = readLine(strippingNewline: true) {
        guard let data = line.data(using: .utf8),
              let message = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { continue }
        DispatchQueue.main.async { handle(message) }
    }
    exit(0)
}.start()
// Without a window-server connection set up first, NSWorkspace's frontmost app would not follow the person's switches.
_ = NSApplication.shared
_ = NSApp.setActivationPolicy(.prohibited)
CFRunLoopRun()
