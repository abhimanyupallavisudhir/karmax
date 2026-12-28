// The person pressing Esc, for test/screen-mac.test.cjs: a key event no tavya-screen posted (not marked, another process).
import CoreGraphics
import Foundation

for down in [true, false] {
    CGEvent(keyboardEventSource: nil, virtualKey: 53, keyDown: down)?.post(tap: .cghidEventTap)
    usleep(50_000)
}
usleep(300_000)
