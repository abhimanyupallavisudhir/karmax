//! `Remote` over tavya's HTTP API: Files' own routes (wiki features/project-files), as the console
//! and the phone apps use them. TLS is rustls with the operating system's certificate verifier, so
//! a Mac or PC trusts exactly what its browser trusts.

use crate::remote::*;
use base64::Engine as _;
use percent_encoding::{utf8_percent_encode, AsciiSet, NON_ALPHANUMERIC};
use serde_json::{json, Value};
use std::fs::File;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

/// Where the bearer token comes from (the OS layer: the keychain on a Mac).
pub trait TokenSource: Send + Sync {
    fn token(&self) -> Option<String>;
}

/// Files under this size go in one request (`POST …/files/uploads`), larger ones resumable (tus), as the console does.
pub const ONE_REQUEST_MAX: u64 = 16 * 1024 * 1024;
/// A resumable upload's part: well under a minute at any usable speed (Node ends a request at 5 minutes).
pub const PART: u64 = 32 * 1024 * 1024;

pub struct Http {
    agent: ureq::Agent,
    /// `<server>/api/projects/<project>/files`
    base: String,
    token: Arc<dyn TokenSource>,
    /// The token as last read (the keychain is read again only when tavya says it is no longer good: 401).
    cached: std::sync::Mutex<Option<String>>,
}

type Response = ureq::http::Response<ureq::Body>;

impl Http {
    pub fn new(server: &str, project_id: &str, token: Arc<dyn TokenSource>) -> Http {
        let tls = ureq::tls::TlsConfig::builder()
            .provider(ureq::tls::TlsProvider::Rustls)
            .root_certs(ureq::tls::RootCerts::PlatformVerifier)
            .build();
        let agent: ureq::Agent = ureq::Agent::config_builder()
            .tls_config(tls)
            .http_status_as_error(false)
            .user_agent(format!("tavya-sync/{}", env!("CARGO_PKG_VERSION")))
            .timeout_connect(Some(Duration::from_secs(20)))
            .timeout_recv_response(Some(Duration::from_secs(120)))
            .build()
            .into();
        Http { agent, base: format!("{}/api/projects/{}/files", server.trim_end_matches('/'), enc(project_id)), token, cached: Default::default() }
    }

    /// The `authorization` header: the token as last read, else read now.
    fn auth(&self) -> Result<String, RemoteError> {
        let mut cached = self.cached.lock().unwrap_or_else(|p| p.into_inner());
        if cached.is_none() { *cached = self.token.token().filter(|t| !t.is_empty()); }
        cached.as_ref().map(|t| format!("Bearer {t}")).ok_or(RemoteError::Unauthorized)
    }

    /// One request, sent with the token; if tavya answers 401, once more with the token read again (the app renewed it).
    fn send(&self, request: impl Fn(String) -> Result<Response, ureq::Error>) -> Result<Response, RemoteError> {
        let used = self.auth()?;
        let response = request(used.clone()).map_err(transport)?;
        if response.status().as_u16() != 401 { return Ok(response); }
        {
            let mut cached = self.cached.lock().unwrap_or_else(|p| p.into_inner());
            if cached.as_ref().map(|t| format!("Bearer {t}")).as_deref() == Some(used.as_str()) { *cached = None; }
        }
        let fresh = self.auth()?;
        if fresh == used { return Ok(response); }
        request(fresh).map_err(transport)
    }

    fn get_json(&self, url: &str) -> Result<Value, RemoteError> {
        json_of(self.send(|auth| self.agent.get(url).header("authorization", auth).header("accept", "application/json").call())?)
    }

    fn post_json(&self, url: &str, body: &Value) -> Result<Value, RemoteError> {
        let body = body.to_string();
        json_of(self.send(|auth| self.agent.post(url).header("authorization", auth).header("content-type", "application/json").send(body.as_str()))?)
    }

    /// One batch of Files changes, logged as a sync client's.
    fn changes(&self, changes: Value) -> Result<Value, RemoteError> {
        self.post_json(&format!("{}/changes", self.base), &json!({ "via": "sync", "changes": changes }))
    }

    /// A file of any size staged for `files/changes`: the upload id to write.
    /// The upload's id, and whether it is resumable (kept until a write uses it).
    fn upload(&self, path: &str, source: &Path, transfer: &mut dyn Transfer) -> Result<(String, bool), RemoteError> {
        let size = std::fs::metadata(source).map_err(local)?.len();
        if size < ONE_REQUEST_MAX {
            let mut bytes = Vec::with_capacity(size as usize);
            File::open(source).map_err(local)?.read_to_end(&mut bytes).map_err(local)?;
            if transfer.cancelled() { return Err(RemoteError::Cancelled); }
            let url = format!("{}/uploads", self.base);
            let response = self.send(|auth| self.agent.post(&url).header("authorization", auth).header("content-type", "application/octet-stream").send(&bytes[..]))?;
            let body = json_of(response)?;
            transfer.progress(size, size);
            return body["upload"].as_str().map(|id| (id.to_string(), false)).ok_or_else(|| RemoteError::Unavailable("The server did not name the upload.".into()));
        }
        // Resumable (tus 1.0, features/project-files § Resumable uploads): parts chunked into the data as they arrive.
        let metadata = format!("path {}", base64::engine::general_purpose::STANDARD.encode(path));
        let create = format!("{}/uploads", self.base);
        let response = self.send(|auth| self.agent.post(&create).header("authorization", auth)
            .header("tus-resumable", "1.0.0").header("upload-length", size.to_string()).header("upload-metadata", metadata.as_str()).send_empty())?;
        let status = response.status().as_u16();
        if status != 201 { return Err(json_of(response).err().unwrap_or(RemoteError::Refused(status, "The upload was refused.".into()))); }
        let location = response.headers().get("location").and_then(|v| v.to_str().ok()).unwrap_or_default().to_string();
        let id = location.rsplit('/').next().unwrap_or_default().to_string();
        if id.is_empty() { return Err(RemoteError::Unavailable("The server did not name the upload.".into())); }
        let url = format!("{}/uploads/{}", self.base, enc(&id));
        let mut file = File::open(source).map_err(local)?;
        let mut offset = 0u64;
        let mut failures = 0;
        while offset < size {
            if transfer.cancelled() {
                let _ = self.send(|auth| self.agent.delete(&url).header("authorization", auth).header("tus-resumable", "1.0.0").call());
                return Err(RemoteError::Cancelled);
            }
            let length = PART.min(size - offset);
            let mut part = vec![0u8; length as usize];
            std::io::Seek::seek(&mut file, std::io::SeekFrom::Start(offset)).map_err(local)?;
            file.read_exact(&mut part).map_err(local)?;
            let sent = self.send(|auth| self.agent.patch(&url).header("authorization", auth).header("tus-resumable", "1.0.0")
                .header("upload-offset", offset.to_string()).header("content-type", "application/offset+octet-stream")
                .send(&part[..]));
            match sent {
                Ok(response) if response.status().as_u16() == 204 => {
                    offset = header_u64(&response, "upload-offset").unwrap_or(offset + length);
                    failures = 0;
                    transfer.progress(offset, size);
                }
                Ok(response) if matches!(response.status().as_u16(), 409 | 423) || response.status().as_u16() >= 500 => {
                    failures += 1;
                    if failures > 5 { return Err(json_of(response).err().unwrap_or(RemoteError::Unavailable("The upload stopped.".into()))); }
                    offset = self.offset_of(&url)?;
                }
                Ok(response) => return Err(json_of(response).err().unwrap_or(RemoteError::Unavailable("The upload stopped.".into()))),
                Err(error) => {
                    // A dropped connection: ask where the server is, and go on from there.
                    failures += 1;
                    if failures > 5 { return Err(error); }
                    std::thread::sleep(Duration::from_millis(500 * failures));
                    offset = self.offset_of(&url)?;
                }
            }
        }
        Ok((id, true))
    }

    fn offset_of(&self, url: &str) -> Result<u64, RemoteError> {
        let response = self.send(|auth| self.agent.head(url).header("authorization", auth).header("tus-resumable", "1.0.0").call())?;
        if response.status().as_u16() != 200 { return Err(error_of(response.status().as_u16(), "The upload is gone.".into())); }
        header_u64(&response, "upload-offset").ok_or_else(|| RemoteError::Unavailable("The server did not say where the upload is.".into()))
    }
}

impl Remote for Http {
    fn feed(&self, cursor: Option<&str>, limit: u32) -> Result<Feed, RemoteError> {
        let url = match cursor {
            Some(cursor) => format!("{}/sync?cursor={}&limit={limit}", self.base, enc(cursor)),
            None => format!("{}/sync", self.base),
        };
        let body = self.get_json(&url)?;
        Ok(Feed {
            cursor: body["cursor"].as_str().unwrap_or_default().to_string(),
            more: body["more"].as_bool().unwrap_or(false),
            places: body["places"].as_array().map(|list| list.iter().map(|p| Place {
                place: text(&p["place"]), path: text(&p["path"]), kind: text(&p["kind"]), shape: p["shape"].as_str().map(str::to_string),
                version: p["version"].as_str().map(str::to_string), logged: p["logged"].as_bool(), writable: p["writable"].as_bool().unwrap_or(false),
            }).collect()).unwrap_or_default(),
            changes: body["changes"].as_array().map(|list| list.iter().map(|c| Change {
                place: text(&c["place"]), path: text(&c["path"]), op: text(&c["op"]), from_path: c["fromPath"].as_str().map(str::to_string),
                kind: text(&c["kind"]), version: text(&c["version"]), content_id: c["contentId"].as_str().map(str::to_string),
                size: c["size"].as_u64(), at: c["at"].as_i64().unwrap_or(0), seq: c["seq"].as_u64(),
            }).collect()).unwrap_or_default(),
        })
    }

    fn list(&self, path: &str, after: Option<&str>, limit: u32) -> Result<Listing, RemoteError> {
        let mut url = format!("{}?path={}&versions=1&limit={limit}", self.base, enc(path));
        if let Some(after) = after { url.push_str(&format!("&after={}", enc(after))); }
        let body = self.get_json(&url)?;
        if body["kind"].as_str() != Some("directory") { return Err(RemoteError::NotFound(format!("{path} is not a folder"))); }
        Ok(Listing { entries: body["entries"].as_array().map(|list| list.iter().map(entry).collect()).unwrap_or_default(),
            next: body["next"].as_str().map(str::to_string) })
    }

    fn stat(&self, path: &str) -> Result<Option<RemoteEntry>, RemoteError> {
        match self.get_json(&format!("{}?path={}&limit=1", self.base, enc(path))) {
            Ok(body) => Ok(Some(RemoteEntry { name: crate::paths::name(path).to_string(), kind: kind_of(&body["kind"]),
                size: body["size"].as_u64().unwrap_or(0), modified: body["modified"].as_i64().unwrap_or(0),
                version: body["version"].as_str().map(str::to_string), mount: None })),
            Err(RemoteError::NotFound(_)) => Ok(None),
            Err(error) => Err(error),
        }
    }

    fn download(&self, path: &str, offset: u64, length: Option<u64>, expect: Option<&str>, out: &mut dyn Write, transfer: &mut dyn Transfer)
        -> Result<Downloaded, RemoteError> {
        // Range reads read only the blobs covering the range (planned/files-drive D1). A resumed download names the
        // version it holds (If-Match), so it never splices two versions: 412 → Conflict, start again.
        self.download_version(path, offset, length, expect, out, transfer)
    }

    fn stage(&self, path: &str, source: &Path, transfer: &mut dyn Transfer) -> Result<Staged, RemoteError> {
        let (id, reusable) = self.upload(path, source, transfer)?;
        if transfer.cancelled() { return Err(RemoteError::Cancelled); }
        Ok(Staged { id, reusable })
    }

    fn commit(&self, op: Op) -> Result<Committed, RemoteError> {
        let change = match &op {
            Op::Write { path, staged, expect } => {
                let expect = match expect { Expect::Absent => Value::Null, Expect::Version(v) => Value::String(v.clone()) };
                json!({ "op": "write", "path": path, "upload": staged.id, "expect": expect })
            }
            Op::Mkdir { path } => json!({ "op": "mkdir", "path": path }),
            Op::Delete { path, expect, seen } => {
                let mut change = json!({ "op": "delete", "path": path });
                if let Some(expect) = expect { change["expect"] = json!(expect); }
                if let Some(seen) = seen { change["seen"] = json!(seen); }
                change
            }
            Op::Move { from, to } => json!({ "op": "move", "from": from, "to": to }),
        };
        let body = self.changes(json!([change]))?;
        let version = match &op { Op::Write { path, .. } => body["versions"][path.as_str()].as_str().map(str::to_string), _ => None };
        let revisions = body["revisions"].as_object().map(|places| places.iter()
            .filter_map(|(place, revision)| revision.as_str().map(|r| (place.clone(), r.to_string()))).collect()).unwrap_or_default();
        let seqs = body["seqs"].as_object().map(|places| places.iter()
            .filter_map(|(place, seq)| seq.as_u64().map(|n| (place.clone(), n))).collect()).unwrap_or_default();
        Ok(Committed { version, revisions, seqs })
    }
}

impl Http {
    /// A download of `path` from `offset`, of the version `expect` when given.
    pub fn download_version(&self, path: &str, offset: u64, length: Option<u64>, expect: Option<&str>, out: &mut dyn Write, transfer: &mut dyn Transfer)
        -> Result<Downloaded, RemoteError> {
        let url = format!("{}/raw?path={}&download=1", self.base, enc(path));
        let ranged = offset > 0 || length.is_some();
        let range = match length { Some(n) => format!("bytes={offset}-{}", offset + n.max(1) - 1), None => format!("bytes={offset}-") };
        let if_match = expect.map(|version| format!("\"{version}\""));
        let mut response = self.send(|auth| {
            let mut request = self.agent.get(&url).header("authorization", auth);
            if ranged { request = request.header("range", range.as_str()); }
            if let Some(tag) = &if_match { request = request.header("if-match", tag.as_str()); }
            request.call()
        })?;
        let status = response.status().as_u16();
        if status == 412 { return Err(RemoteError::Conflict("It changed while downloading.".into())); }
        if status == 416 { return Ok(Downloaded { version: etag(&response), size: offset }); }
        if status != 200 && status != 206 { return Err(json_of(response).err().unwrap_or(RemoteError::Refused(status, "Download refused".into()))); }
        let version = etag(&response);
        transfer.started(version.as_deref());
        let content_range = response.headers().get("content-range").and_then(|v| v.to_str().ok()).map(str::to_string);
        let body_length = header_u64(&response, "content-length");
        // What the answer holds: 206, the bytes from where its Content-Range says (it must be where we asked); 200, the
        // whole file (a server or proxy that ignored the range), whose bytes before `offset` are skipped, never appended.
        let (size, skip) = if status == 206 {
            let range = content_range.as_deref().and_then(parse_content_range)
                .ok_or_else(|| RemoteError::Unavailable("The server's answer didn't say which bytes it holds.".into()))?;
            if range.0 != offset { return Err(RemoteError::Unavailable(format!("The server answered from byte {} instead of {offset}.", range.0))); }
            (range.1, 0)
        } else {
            (body_length.ok_or_else(|| RemoteError::Unavailable("The server's answer didn't say the file's size.".into()))?, offset)
        };
        let end = length.map_or(size, |n| offset.saturating_add(n).min(size));
        let mut reader = response.body_mut().with_config().limit(u64::MAX).reader();
        let mut buffer = vec![0u8; 1 << 20];
        let (mut skipped, mut done) = (0u64, offset);
        while done < end {
            if transfer.cancelled() { return Err(RemoteError::Cancelled); }
            let n = reader.read(&mut buffer).map_err(|e| RemoteError::Unavailable(format!("The download stopped: {e}")))?;
            if n == 0 { break; }
            let mut chunk = &buffer[..n];
            if skipped < skip {
                let drop = (skip - skipped).min(chunk.len() as u64);
                skipped += drop;
                chunk = &chunk[drop as usize..];
            }
            let take = (end - done).min(chunk.len() as u64) as usize;
            out.write_all(&chunk[..take]).map_err(local)?;
            done += take as u64;
            if take > 0 { transfer.progress(done, size); }
        }
        // Short of what was asked: the connection ended early (the caller resumes from `done`).
        if done < end { return Err(RemoteError::Unavailable(format!("The download stopped at byte {done} of {end}."))); }
        Ok(Downloaded { version, size })
    }
}

fn entry(e: &Value) -> RemoteEntry {
    RemoteEntry { name: text(&e["name"]), kind: kind_of(&e["kind"]), size: e["size"].as_u64().unwrap_or(0), modified: e["modified"].as_i64().unwrap_or(0),
        version: e["version"].as_str().map(str::to_string), mount: e["mount"].as_str().map(str::to_string) }
}

fn kind_of(kind: &Value) -> EntryKind {
    match kind.as_str() { Some("file") => EntryKind::File, Some("directory") => EntryKind::Folder, _ => EntryKind::Other }
}

fn text(v: &Value) -> String { v.as_str().unwrap_or_default().to_string() }

/// Everything but RFC 3986's unreserved characters, so a path or id survives as one segment or query value.
const COMPONENT: &AsciiSet = &NON_ALPHANUMERIC.remove(b'-').remove(b'_').remove(b'.').remove(b'~');

fn enc(text: &str) -> String { utf8_percent_encode(text, COMPONENT).to_string() }

/// `bytes <first>-<last>/<size>`: (first, size).
fn parse_content_range(value: &str) -> Option<(u64, u64)> {
    let rest = value.trim().strip_prefix("bytes ")?;
    let (span, size) = rest.split_once('/')?;
    let (first, _) = span.split_once('-')?;
    Some((first.trim().parse().ok()?, size.trim().parse().ok()?))
}

fn etag(response: &ureq::http::Response<ureq::Body>) -> Option<String> {
    response.headers().get("etag").and_then(|v| v.to_str().ok()).map(|v| v.trim_start_matches("W/").trim_matches('"').to_string())
}

fn header_u64(response: &ureq::http::Response<ureq::Body>, name: &str) -> Option<u64> {
    response.headers().get(name).and_then(|v| v.to_str().ok()).and_then(|v| v.parse().ok())
}

fn json_of(mut response: ureq::http::Response<ureq::Body>) -> Result<Value, RemoteError> {
    let status = response.status().as_u16();
    let body = response.body_mut().with_config().limit(64 * 1024 * 1024).read_to_string().unwrap_or_default();
    let value: Value = serde_json::from_str(&body).unwrap_or(Value::Null);
    if (200..300).contains(&status) { return Ok(value); }
    let message = value["error"].as_str().unwrap_or_default().to_string();
    if status == 410 { return Err(RemoteError::CursorExpired); }
    Err(error_of(status, message))
}

fn error_of(status: u16, message: String) -> RemoteError {
    match status {
        401 => RemoteError::Unauthorized,
        403 => RemoteError::Forbidden(message),
        404 => RemoteError::NotFound(message),
        409 | 412 => RemoteError::Conflict(message),
        410 => RemoteError::CursorExpired,
        507 => RemoteError::Quota(message),
        500..=599 => RemoteError::Unavailable(if message.is_empty() { format!("tavya answered {status}") } else { message }),
        _ => RemoteError::Refused(status, message),
    }
}

fn transport(error: ureq::Error) -> RemoteError { RemoteError::Unavailable(format!("Can’t reach tavya: {error}")) }

fn local(error: std::io::Error) -> RemoteError { RemoteError::Refused(0, format!("local file: {error}")) }
