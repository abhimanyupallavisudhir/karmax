//! `Http` (the engine's client of tavya's Files API) against a minimal local HTTP server: what a real server, proxy or
//! dropped connection may answer that the in-memory tavya does not.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use tavya_sync::http::{Http, TokenSource};
use tavya_sync::remote::{Remote, RemoteError, Transfer};

/// Serves each request with `answer(request head)` (raw bytes; the connection closes after it). Returns the base URL.
fn serve(answer: impl Fn(&str) -> Vec<u8> + Send + 'static) -> (String, Arc<Mutex<Vec<String>>>) {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let seen = Arc::new(Mutex::new(Vec::new()));
    let log = seen.clone();
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(mut stream) = stream else { continue };
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut head = String::new();
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 || line == "\r\n" { break; }
                head.push_str(&line);
            }
            let length = head.lines().find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0))).unwrap_or(0);
            let mut body = vec![0u8; length];
            let _ = reader.read_exact(&mut body);
            log.lock().unwrap().push(head.clone());
            let _ = stream.write_all(&answer(&head));
            let _ = stream.flush();
        }
    });
    (url, seen)
}

struct Fixed(&'static str);
impl TokenSource for Fixed { fn token(&self) -> Option<String> { Some(self.0.to_string()) } }

struct Quiet;
impl Transfer for Quiet {
    fn progress(&mut self, _: u64, _: u64) {}
    fn cancelled(&self) -> bool { false }
}

const FILE: &[u8] = b"0123456789abcdef";

fn whole(body: &[u8], length: usize) -> Vec<u8> {
    let mut out = format!("HTTP/1.1 200 OK\r\nETag: \"v1\"\r\nContent-Length: {length}\r\nConnection: close\r\n\r\n").into_bytes();
    out.extend_from_slice(body);
    out
}

#[test]
fn a_resumed_range_answered_with_the_whole_file_keeps_only_the_bytes_asked_for() {
    let (url, seen) = serve(|_| whole(FILE, FILE.len()));
    let http = Http::new(&url, "p1", Arc::new(Fixed("t")));
    let mut out = Vec::new();
    let done = http.download("a.bin", 5, None, Some("v1"), &mut out, &mut Quiet).unwrap();
    assert_eq!(out, &FILE[5..], "never the whole file appended after what was already there");
    assert_eq!(done.size, 16);
    let head = seen.lock().unwrap()[0].to_ascii_lowercase();
    assert!(head.contains("range: bytes=5-") && head.contains("if-match: \"v1\""), "{head}");
    // A range of it, answered whole: only that range.
    let mut part = Vec::new();
    http.download("a.bin", 2, Some(3), None, &mut part, &mut Quiet).unwrap();
    assert_eq!(part, b"234");
}

#[test]
fn a_part_from_another_offset_or_a_body_cut_short_is_an_error_never_a_file() {
    let (url, _) = serve(|_| {
        let mut out = b"HTTP/1.1 206 Partial Content\r\nETag: \"v1\"\r\nContent-Range: bytes 0-15/16\r\nContent-Length: 16\r\nConnection: close\r\n\r\n".to_vec();
        out.extend_from_slice(FILE);
        out
    });
    let http = Http::new(&url, "p1", Arc::new(Fixed("t")));
    let error = http.download("a.bin", 5, None, Some("v1"), &mut Vec::new(), &mut Quiet).unwrap_err();
    assert!(matches!(error, RemoteError::Unavailable(_)), "{error:?}");
    let (url, _) = serve(|_| whole(&FILE[..10], FILE.len()));
    let http = Http::new(&url, "p1", Arc::new(Fixed("t")));
    let mut out = Vec::new();
    let error = http.download("a.bin", 0, None, None, &mut out, &mut Quiet).unwrap_err();
    assert!(matches!(error, RemoteError::Unavailable(_)), "{error:?}");
}

/// The keychain: counts its reads; gives `new` once the app renewed it.
struct Keychain { reads: AtomicUsize }
impl TokenSource for Keychain {
    fn token(&self) -> Option<String> { Some(if self.reads.fetch_add(1, Ordering::SeqCst) == 0 { "old".into() } else { "new".into() }) }
}

#[test]
fn reads_the_token_once_and_again_only_when_tavya_says_it_is_no_longer_good() {
    let (url, seen) = serve(|head| {
        let body = br#"{"cursor":"c1","more":false,"places":[],"changes":[]}"#;
        if head.to_ascii_lowercase().contains("authorization: bearer new") {
            let mut out = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n", body.len()).into_bytes();
            out.extend_from_slice(body);
            out
        } else {
            b"HTTP/1.1 401 Unauthorized\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}".to_vec()
        }
    });
    let keychain = Arc::new(Keychain { reads: AtomicUsize::new(0) });
    let http = Http::new(&url, "p1", keychain.clone());
    assert_eq!(http.feed(None, 10).unwrap().cursor, "c1");
    assert_eq!(http.feed(None, 10).unwrap().cursor, "c1");
    assert_eq!(keychain.reads.load(Ordering::SeqCst), 2, "read at first, and again after the 401 only");
    assert_eq!(seen.lock().unwrap().len(), 3);
}
