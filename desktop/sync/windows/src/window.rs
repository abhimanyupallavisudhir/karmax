//! Which bytes a download fetches. Cloud Files asks for a required range (what the app is waiting for) and offers an
//! optional one (what it may read next); the layer fetches the required range, aligned to 4 KiB as Cloud Files wants,
//! plus read-ahead to 8 MiB past its start (the end of the file at most), so a video or a PDF opens without downloading the whole
//! file and plays without a round trip per read. The engine reads it by range (`fetch_range`, `files/raw` with
//! `Range` and `If-Match`) and the layer hands it over in 1 MiB transfers.

pub const ALIGN: u64 = 4096;
pub const READ_AHEAD: u64 = 8 << 20;
pub const TRANSFER: u64 = 1 << 20;

/// `(offset, length)` to fetch for a request, inside a file of `size` bytes.
pub fn fetch_window(required_offset: u64, required_length: u64, optional_offset: u64, optional_length: u64, size: u64) -> (u64, u64) {
    if size == 0 { return (0, 0); }
    let start = (required_offset.min(size) / ALIGN) * ALIGN;
    let required_end = required_offset.saturating_add(required_length).min(size);
    // Read-ahead past what the app asked for, also beyond the optional range: Cloud Files takes any range of the file
    // (a provider may even hydrate in the background, outside a callback), and fewer, larger reads are what make a
    // sequential read fast (the Windows runner measured 13 MiB/s when only the asked ranges were fetched).
    let optional_end = if optional_length > 0 { optional_offset.saturating_add(optional_length).min(size) } else { required_end };
    let ahead = start.saturating_add(READ_AHEAD).min(size);
    let mut end = required_end.max(ahead).max(optional_end.min(start.saturating_add(READ_AHEAD)));
    end = end.div_ceil(ALIGN).saturating_mul(ALIGN);
    if end > size { end = size; }
    (start, end.saturating_sub(start))
}

/// The end of a window starting at `start`, its read-ahead stopped where a download of the same file already in flight
/// (`others`, as `(start, end)`) begins. Windows asks for the next pages while the first are still coming; each fetching
/// 8 MiB ahead would fetch the same bytes several times (seen on the Windows runner: 1, 2, 4, 6 MiB… each with 8 MiB
/// ahead). What the request itself needs is always fetched.
pub fn clip_ahead(start: u64, required_end: u64, end: u64, size: u64, others: &[(u64, u64)]) -> u64 {
    let must = required_end.div_ceil(ALIGN).saturating_mul(ALIGN).min(size).max(start).min(end);
    let mut limit = end;
    for &(other_start, other_end) in others {
        if other_end <= must || other_start >= limit { continue; }
        limit = other_start.max(must);
    }
    limit
}

/// The transfers for `(offset, length)`: each ≤ 1 MiB and 4 KiB-aligned, the last one ending at the window's end
/// (which is aligned, or the end of the file).
pub fn transfers(offset: u64, length: u64) -> Vec<(u64, u64)> {
    let mut out = Vec::new();
    let end = offset + length;
    let mut at = offset;
    while at < end {
        let next = (at + TRANSFER).min(end);
        out.push((at, next - at));
        at = next;
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn small_files_come_whole() {
        assert_eq!(fetch_window(0, 4096, 0, 300_000, 300_000), (0, 300_000));
        assert_eq!(fetch_window(1000, 50, 0, 0, 300_000), (0, 300_000), "a small file comes whole on its first read");
        assert_eq!(fetch_window(0, 10, 0, 0, 10), (0, 10));
        assert_eq!(fetch_window(0, 0, 0, 0, 0), (0, 0));
    }

    #[test]
    fn big_files_by_range_with_read_ahead() {
        let gb5 = 5u64 << 30;
        // The first page of a 5 GB video: what is asked, plus 8 MiB the app may read next, not the file.
        assert_eq!(fetch_window(0, 65_536, 0, gb5, gb5), (0, READ_AHEAD));
        // Near the end: aligned, and to the end of the file at most.
        let (start, length) = fetch_window(gb5 - 1000, 1000, gb5 - 1000, 1000, gb5);
        assert_eq!((start % ALIGN, start + length), (0, gb5));
        // Unaligned in the middle, no optional range: from the aligned start, 8 MiB ahead.
        assert_eq!(fetch_window(5000, 100, 0, 0, gb5), (4096, READ_AHEAD));
        // The required range is always covered, even past the read-ahead.
        assert_eq!(fetch_window(0, 20 << 20, 0, 0, gb5), (0, 20 << 20));
    }

    #[test]
    fn read_ahead_stops_at_downloads_in_flight() {
        let mib = 1u64 << 20;
        let gb5 = 5u64 << 30;
        // Nothing else in flight: the whole window.
        assert_eq!(clip_ahead(0, 65_536, 8 * mib, gb5, &[]), 8 * mib);
        // Another download further on, beyond the window: untouched.
        assert_eq!(clip_ahead(0, 65_536, 8 * mib, gb5, &[(8 * mib, 16 * mib)]), 8 * mib);
        // One starting inside the read-ahead: stop there.
        assert_eq!(clip_ahead(0, 65_536, 8 * mib, gb5, &[(4 * mib, 12 * mib)]), 4 * mib);
        // One already covering what is asked: only what is asked (aligned), no read-ahead.
        assert_eq!(clip_ahead(mib, mib + 65_536, 9 * mib, gb5, &[(0, 8 * mib)]), mib + 65_536);
        assert_eq!(clip_ahead(mib, mib + 1000, 9 * mib, gb5, &[(0, 8 * mib)]), mib + 4096);
        // Behind it only: untouched.
        assert_eq!(clip_ahead(16 * mib, 16 * mib + 10, 24 * mib, gb5, &[(0, 8 * mib)]), 24 * mib);
        // The end of the file stays the end.
        assert_eq!(clip_ahead(gb5 - 4096, gb5 - 10, gb5, gb5, &[(gb5 - 4096, gb5)]), gb5);
    }

    #[test]
    fn transfers_are_aligned_pieces() {
        assert_eq!(transfers(0, 300_000), vec![(0, 300_000)]);
        let pieces = transfers(4096, (3 << 20) + 10);
        assert_eq!(pieces.len(), 4);
        assert!(pieces[..3].iter().all(|(at, len)| at % ALIGN == 0 && *len == TRANSFER));
        assert_eq!(pieces[3], (4096 + (3 << 20), 10));
        assert!(transfers(0, 0).is_empty());
    }
}
