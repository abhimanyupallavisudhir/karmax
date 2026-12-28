// The person moving the mouse, for test/screen-mac.test.cjs: unmarked mouse moves posted by another process, each
// timed from its post to a tap at the END of the session's taps (after tavya-screen's, which sits at the head). An
// active tap that waited on anything would hold every one of them up. Prints {"posted", "seen", "maxMs", "meanMs"}.
import CoreGraphics
import Foundation

let BASE: Int64 = 0x6D_6F_76_65_00_00 // "move", then the move's number
let count = 40
var posted = [Int64: UInt64]()
var delays = [Double]()
let lock = NSLock()

let callback: CGEventTapCallBack = { _, type, event, _ in
    let tag = event.getIntegerValueField(.eventSourceUserData)
    if type == .mouseMoved && tag & ~0xFFFF == BASE {
        let now = DispatchTime.now().uptimeNanoseconds
        lock.lock()
        if let at = posted[tag] { delays.append(Double(now - at) / 1e6) }
        lock.unlock()
    }
    return Unmanaged.passUnretained(event)
}
guard let tap = CGEvent.tapCreate(tap: .cgSessionEventTap, place: .tailAppendEventTap, options: .defaultTap,
                                  eventsOfInterest: CGEventMask(1) << CGEventMask(CGEventType.mouseMoved.rawValue),
                                  callback: callback, userInfo: nil) else {
    print("{\"error\": \"no event tap (Accessibility)\"}"); exit(1)
}
Thread {
    CFRunLoopAddSource(CFRunLoopGetCurrent(), CFMachPortCreateRunLoopSource(nil, tap, 0), .commonModes)
    CGEvent.tapEnable(tap: tap, enable: true)
    CFRunLoopRun()
}.start()
usleep(300_000)

let source = CGEventSource(stateID: .hidSystemState)
for i in 0..<count {
    let tag = BASE | Int64(i)
    let point = CGPoint(x: 300 + Double(i % 20) * 7, y: 300 + Double(i % 7) * 5)
    guard let move = CGEvent(mouseEventSource: source, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) else { continue }
    move.setIntegerValueField(.eventSourceUserData, value: tag)
    lock.lock(); posted[tag] = DispatchTime.now().uptimeNanoseconds; lock.unlock()
    move.post(tap: .cghidEventTap)
    usleep(25_000)
}
usleep(2_000_000) // a held-up event would arrive late, or (tap timed out) not through tavya-screen's tap at all
lock.lock()
let seen = delays.count
let maxMs = delays.max() ?? -1
let meanMs = seen > 0 ? delays.reduce(0, +) / Double(seen) : -1
lock.unlock()
print("{\"posted\": \(count), \"seen\": \(seen), \"maxMs\": \(maxMs), \"meanMs\": \(meanMs)}")
