//! What the app's keys and points become on Windows: X keysyms (desktop/src/screen/keys.cjs) → virtual keys, and
//! screen pixels → SendInput's absolute coordinates. Pure, so tested on every OS.
#![cfg_attr(not(windows), allow(dead_code))]

/// Every event this helper sends carries this (ASCII "tavy") in dwExtraInfo. 32 bits: Windows keeps only the low 32
/// bits of a mouse event's extra info on its way to the hooks (a 64-bit mark came back cut, as the person's).
pub const MARK: usize = 0x74_61_76_79;

/// A virtual key, and whether it is one of the keyboard's extended keys (the arrows, Home, the right-hand modifiers…),
/// which Windows tells apart by a flag (else an arrow arrives as the keypad's 4, 6, 8 or 2).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Key {
    pub vk: u16,
    pub extended: bool,
}

const fn key(vk: u16) -> Key {
    Key { vk, extended: false }
}
const fn ext(vk: u16) -> Key {
    Key { vk, extended: true }
}

/// ctrl, shift, alt, AltGr (the right Alt), super (the Windows key).
pub fn modifier(sym: u32) -> Option<Key> {
    Some(match sym {
        0xFFE3 => key(0x11),
        0xFFE1 => key(0x10),
        0xFFE9 => key(0x12),
        0xFE03 => ext(0xA5),
        0xFFEB => ext(0x5B),
        _ => return None,
    })
}

/// Keys with a name (enter, the arrows, F1…F24).
pub fn named(sym: u32) -> Option<Key> {
    Some(match sym {
        0xFF0D => key(0x0D),
        0xFF09 => key(0x09),
        0x20 => key(0x20),
        0xFF08 => key(0x08),
        0xFF1B => key(0x1B),
        0xFFFF => ext(0x2E),
        0xFF63 => ext(0x2D),
        0xFF50 => ext(0x24),
        0xFF57 => ext(0x23),
        0xFF55 => ext(0x21),
        0xFF56 => ext(0x22),
        0xFF51 => ext(0x25),
        0xFF52 => ext(0x26),
        0xFF53 => ext(0x27),
        0xFF54 => ext(0x28),
        0xFF67 => ext(0x5D),
        0xFF61 => key(0x2C),
        0xFFE5 => key(0x14),
        0xFF7F => ext(0x90),
        0xFF14 => key(0x91),
        0xFF13 => key(0x13),
        0xFFBE..=0xFFD5 => key(0x70 + (sym - 0xFFBE) as u16),
        _ => return None,
    })
}

/// The character a keysym stands for (Latin-1 as itself, any other code point as 0x01000000 + it).
pub fn keysym_char(sym: u32) -> Option<char> {
    let cp = if sym >= 0x0100_0000 { sym - 0x0100_0000 } else if sym < 0x100 { sym } else { return None };
    if cp < 0x20 {
        return None;
    }
    char::from_u32(cp)
}

/// A pixel of a screen `size` pixels wide (or high) as SendInput's absolute coordinate (0…65535 across the screen):
/// the pixel's centre, so Windows' own scaling (`absolute × size / 65536`, rounded down) lands on that very pixel.
pub fn absolute(at: i32, size: i32) -> i32 {
    if size <= 1 {
        return 0;
    }
    let at = at.clamp(0, size - 1) as i64;
    (((2 * at + 1) * 65536) / (2 * size as i64)).min(65535) as i32
}

/// The pixel Windows puts the pointer on for an absolute coordinate.
#[cfg(test)]
pub fn pixel(absolute: i32, size: i32) -> i32 {
    ((absolute as i64 * size as i64) / 65536) as i32
}

/// One mouse wheel notch is WHEEL_DELTA; up and right are positive.
pub fn wheel(direction: &str) -> Option<(bool, i32)> {
    const DELTA: i32 = 120;
    Some(match direction {
        "up" => (false, DELTA),
        "down" => (false, -DELTA),
        "right" => (true, DELTA),
        "left" => (true, -DELTA),
        _ => return None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_pixel_maps_back_to_itself() {
        for size in [1, 2, 768, 1080, 1440, 2160, 4320] {
            for at in 0..size {
                assert_eq!(pixel(absolute(at, size), size), at, "{at} of {size}");
            }
        }
        assert_eq!(pixel(absolute(-5, 1080), 1080), 0);
        assert_eq!(pixel(absolute(5000, 1080), 1080), 1079);
    }

    #[test]
    fn the_mark_survives_windows_cutting_it_to_32_bits() {
        assert_eq!(MARK as u32 as usize, MARK);
    }

    #[test]
    fn keys_arrows_are_extended_and_letters_are_characters() {
        assert_eq!(named(0xFF51), Some(Key { vk: 0x25, extended: true }));
        assert_eq!(named(0xFF0D), Some(Key { vk: 0x0D, extended: false }));
        assert_eq!(named(0xFFBE), Some(key(0x70)));
        assert_eq!(named(0xFFD5), Some(key(0x87)), "F24");
        assert_eq!(modifier(0xFFEB), Some(ext(0x5B)), "super is the Windows key");
        assert_eq!(keysym_char(0x61), Some('a'));
        assert_eq!(keysym_char(0xE9), Some('é'));
        assert_eq!(keysym_char(0x0100_20AC), Some('€'));
        assert_eq!(keysym_char(0xFF0D), None);
        assert_eq!(wheel("up"), Some((false, 120)));
        assert_eq!(wheel("left"), Some((true, -120)));
        assert_eq!(wheel("sideways"), None);
    }
}
