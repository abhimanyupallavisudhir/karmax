//! The Windows calls behind tavya-screen's requests (see main.rs for the protocol).
use crate::keys::{self, Key, MARK};
use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{mpsc, Mutex, OnceLock};
use windows::core::{Interface, BOOL, PCWSTR, PWSTR};
use windows::Win32::Foundation::{CloseHandle, HANDLE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM};
use windows::Win32::Graphics::Dwm::{DwmGetWindowAttribute, DWMWA_CLOAKED, DWMWA_EXTENDED_FRAME_BOUNDS};
use windows::Win32::Graphics::Gdi::{
    BitBlt, CreateCompatibleDC, CreateDIBSection, DeleteDC, DeleteObject, GetDC, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER,
    BI_RGB, CAPTUREBLT, DIB_RGB_COLORS, HGDIOBJ, SRCCOPY,
};
use windows::Win32::Security::{
    GetSidSubAuthority, GetSidSubAuthorityCount, GetTokenInformation, TokenIntegrityLevel, TOKEN_MANDATORY_LABEL, TOKEN_QUERY,
};
use windows::Win32::Storage::FileSystem::{GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW};
use windows::Win32::System::Com::{CoCreateInstance, CoInitializeEx, CLSCTX_INPROC_SERVER, COINIT_MULTITHREADED};
use windows::Win32::System::Diagnostics::ToolHelp::{CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W, TH32CS_SNAPPROCESS};
use windows::Win32::System::LibraryLoader::GetModuleHandleW;
use windows::Win32::System::SystemInformation::GetTickCount64;
use windows::Win32::System::Threading::{
    GetCurrentProcess, GetCurrentProcessId, OpenProcess, OpenProcessToken, QueryFullProcessImageNameW, PROCESS_NAME_WIN32,
    PROCESS_QUERY_LIMITED_INFORMATION,
};
use windows::Win32::UI::Accessibility::{CUIAutomation, IUIAutomation, IUIAutomation2, IUIAutomationElement};
use windows::Win32::UI::HiDpi::{SetProcessDpiAwarenessContext, DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2};
use windows::Win32::UI::Input::KeyboardAndMouse::{
    GetKeyboardLayout, MapVirtualKeyExW, SendInput, VkKeyScanExW, HKL, INPUT, INPUT_0, INPUT_KEYBOARD, INPUT_MOUSE, KEYBDINPUT, KEYBD_EVENT_FLAGS,
    KEYEVENTF_EXTENDEDKEY, KEYEVENTF_KEYUP, KEYEVENTF_UNICODE, MAPVK_VK_TO_VSC_EX, MOUSEEVENTF_ABSOLUTE, MOUSEEVENTF_HWHEEL, MOUSEEVENTF_LEFTDOWN,
    MOUSEEVENTF_LEFTUP, MOUSEEVENTF_MIDDLEDOWN, MOUSEEVENTF_MIDDLEUP, MOUSEEVENTF_MOVE, MOUSEEVENTF_RIGHTDOWN, MOUSEEVENTF_RIGHTUP,
    MOUSEEVENTF_WHEEL, MOUSEINPUT, MOUSE_EVENT_FLAGS, VIRTUAL_KEY,
};
use windows::Win32::UI::WindowsAndMessaging::{
    CallNextHookEx, EnumChildWindows, EnumWindows, GetAncestor, GetClassNameW, GetCursorPos, GetDlgCtrlID, GetForegroundWindow,
    GetGUIThreadInfo, GetMessageW, GetSystemMetrics, GetWindowLongPtrW, GetWindowRect, GetWindowTextW, GetWindowThreadProcessId, IsIconic,
    IsWindowVisible, SetWindowsHookExW, WindowFromPoint, GA_ROOT, GUITHREADINFO, GWL_EXSTYLE, HC_ACTION, KBDLLHOOKSTRUCT, MSG, MSLLHOOKSTRUCT,
    SM_CXSCREEN, SM_CYSCREEN, WH_KEYBOARD_LL, WH_MOUSE_LL, WM_KEYDOWN, WM_SYSKEYDOWN, WS_EX_TOPMOST,
};

// ── Output ────────────────────────────────────────────────────────────────

static OUT: Mutex<()> = Mutex::new(());

fn send(mut object: Value, bytes: Option<&[u8]>) {
    if let Some(bytes) = bytes {
        object["bytes"] = json!(bytes.len());
    }
    let mut line = serde_json::to_vec(&object).unwrap_or_default();
    line.push(b'\n');
    let _held = OUT.lock().unwrap_or_else(|e| e.into_inner());
    let mut out = std::io::stdout().lock();
    let _ = out.write_all(&line);
    if let Some(bytes) = bytes {
        let _ = out.write_all(bytes);
    }
    let _ = out.flush();
}

fn wide(s: &str) -> Vec<u16> {
    s.encode_utf16().chain(std::iter::once(0)).collect()
}

fn text(buffer: &[u16], length: i32) -> String {
    String::from_utf16_lossy(&buffer[..length.max(0) as usize])
}

// ── Processes ─────────────────────────────────────────────────────────────

/// What is said of a process: its executable, its product's name, whether it runs above the person's apps.
#[derive(Clone)]
struct Process {
    /// The executable's full path, lowercased.
    path: String,
    exe: String,
    name: String,
    elevated: bool,
}

/// A process's integrity level (the last part of its token's label: medium 0x2000, high 0x3000, system 0x4000).
unsafe fn integrity(process: HANDLE) -> Option<u32> {
    let mut token = HANDLE::default();
    OpenProcessToken(process, TOKEN_QUERY, &mut token).ok()?;
    let mut length = 0u32;
    let _ = GetTokenInformation(token, TokenIntegrityLevel, None, 0, &mut length);
    let mut buffer = vec![0u64; (length as usize).div_ceil(8).max(1)];
    let read = GetTokenInformation(token, TokenIntegrityLevel, Some(buffer.as_mut_ptr().cast()), length, &mut length);
    let _ = CloseHandle(token);
    read.ok()?;
    let label = &*(buffer.as_ptr() as *const TOKEN_MANDATORY_LABEL);
    let count = *GetSidSubAuthorityCount(label.Label.Sid);
    if count == 0 {
        return None;
    }
    Some(*GetSidSubAuthority(label.Label.Sid, (count - 1) as u32))
}

/// The product name in an executable's version resource ("Notepad", "Microsoft Outlook").
unsafe fn product_name(path: &str) -> Option<String> {
    let path = wide(path);
    let size = GetFileVersionInfoSizeW(PCWSTR(path.as_ptr()), None);
    if size == 0 {
        return None;
    }
    let mut data = vec![0u8; size as usize];
    GetFileVersionInfoW(PCWSTR(path.as_ptr()), None, size, data.as_mut_ptr().cast()).ok()?;
    let mut value = std::ptr::null_mut();
    let mut length = 0u32;
    let translation = wide("\\VarFileInfo\\Translation");
    if !VerQueryValueW(data.as_ptr().cast(), PCWSTR(translation.as_ptr()), &mut value, &mut length).as_bool() || length < 4 {
        return None;
    }
    let pair = value as *const u16;
    let (language, codepage) = (*pair, *pair.add(1));
    for field in ["FileDescription", "ProductName"] {
        let key = wide(&format!("\\StringFileInfo\\{language:04x}{codepage:04x}\\{field}"));
        if VerQueryValueW(data.as_ptr().cast(), PCWSTR(key.as_ptr()), &mut value, &mut length).as_bool() && length > 1 {
            let units = std::slice::from_raw_parts(value as *const u16, length as usize);
            let name = String::from_utf16_lossy(units).trim_end_matches('\0').trim().to_string();
            if !name.is_empty() {
                return Some(name);
            }
        }
    }
    None
}

struct Processes {
    own_integrity: u32,
    app: u32,
    /// Product names by executable path: they do not change while the helper runs.
    names: HashMap<String, String>,
    /// For one request: each process seen.
    seen: HashMap<u32, Process>,
    /// The folder the app's executable is in (lowercased, with its trailing separator).
    app_dir: Option<String>,
}

impl Processes {
    fn new(app: u32) -> Self {
        let own_integrity = unsafe { integrity(GetCurrentProcess()) }.unwrap_or(0x2000);
        Processes { own_integrity, app, names: HashMap::new(), seen: HashMap::new(), app_dir: None }
    }

    fn fresh(&mut self) {
        self.seen.clear();
    }

    fn process(&mut self, pid: u32) -> Process {
        if let Some(known) = self.seen.get(&pid) {
            return known.clone();
        }
        let found = unsafe { self.read(pid) };
        self.seen.insert(pid, found.clone());
        found
    }

    unsafe fn read(&mut self, pid: u32) -> Process {
        let Ok(handle) = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid) else {
            // Not even its name is ours to read: the system's own (a protected process).
            return Process { path: String::new(), exe: String::new(), name: String::new(), elevated: true };
        };
        let mut buffer = vec![0u16; 1024];
        let mut length = buffer.len() as u32;
        let path = if QueryFullProcessImageNameW(handle, PROCESS_NAME_WIN32, PWSTR(buffer.as_mut_ptr()), &mut length).is_ok() {
            text(&buffer, length as i32)
        } else {
            String::new()
        };
        // Windows keeps a process of a higher integrity (run as administrator) out of reach of the person's apps:
        // input sent to it is dropped (UIPI). One whose token cannot be read is above us too.
        let elevated = integrity(handle).is_none_or(|level| level > self.own_integrity);
        let _ = CloseHandle(handle);
        let exe = path.rsplit(['\\', '/']).next().unwrap_or("").to_string();
        let name = match self.names.get(&path) {
            Some(name) => name.clone(),
            None => {
                let name = if path.is_empty() { String::new() } else { product_name(&path).unwrap_or_default() };
                self.names.insert(path.clone(), name.clone());
                name
            }
        };
        Process { path: path.to_lowercase(), exe, name, elevated }
    }

    /// The app's own processes: its executable's, its renderers' and helpers' (tavya.exe, from its folder). Not every
    /// process it started: a document the person opens from the app opens in Notepad as the app's child, and that
    /// Notepad is the person's.
    fn own(&mut self, pid: u32) -> bool {
        if pid == self.app {
            return true;
        }
        if self.app_dir.is_none() {
            let app = self.process(self.app).path;
            self.app_dir = Some(match app.rfind('\\') {
                Some(at) => app[..=at].to_string(),
                None => String::new(),
            });
        }
        let dir = self.app_dir.clone().unwrap_or_default();
        !dir.is_empty() && self.process(pid).path.starts_with(&dir)
    }
}

unsafe fn parents() -> HashMap<u32, u32> {
    let mut map = HashMap::new();
    let Ok(snapshot) = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) else { return map };
    let mut entry = PROCESSENTRY32W { dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32, ..Default::default() };
    let mut more = Process32FirstW(snapshot, &mut entry).is_ok();
    while more {
        map.insert(entry.th32ProcessID, entry.th32ParentProcessID);
        more = Process32NextW(snapshot, &mut entry).is_ok();
    }
    let _ = CloseHandle(snapshot);
    map
}

// ── Windows ───────────────────────────────────────────────────────────────

fn rect_json(r: RECT) -> Value {
    json!({ "x": r.left, "y": r.top, "width": r.right - r.left, "height": r.bottom - r.top })
}

unsafe fn class_of(hwnd: HWND) -> String {
    let mut buffer = [0u16; 256];
    let length = GetClassNameW(hwnd, &mut buffer);
    text(&buffer, length)
}

unsafe fn title_of(hwnd: HWND) -> String {
    let mut buffer = [0u16; 512];
    let length = GetWindowTextW(hwnd, &mut buffer);
    text(&buffer, length)
}

/// The window's frame as shown (without Windows 10's invisible resize borders).
unsafe fn frame_of(hwnd: HWND) -> RECT {
    let mut r = RECT::default();
    if DwmGetWindowAttribute(hwnd, DWMWA_EXTENDED_FRAME_BOUNDS, (&mut r as *mut RECT).cast(), std::mem::size_of::<RECT>() as u32).is_err() {
        let _ = GetWindowRect(hwnd, &mut r);
    }
    r
}

unsafe fn cloaked(hwnd: HWND) -> bool {
    let mut value = 0u32;
    DwmGetWindowAttribute(hwnd, DWMWA_CLOAKED, (&mut value as *mut u32).cast(), 4).is_ok() && value != 0
}

unsafe extern "system" fn collect(hwnd: HWND, list: LPARAM) -> BOOL {
    (*(list.0 as *mut Vec<HWND>)).push(hwnd);
    BOOL(1)
}

unsafe fn children(hwnd: HWND) -> Vec<HWND> {
    let mut list: Vec<HWND> = Vec::new();
    let _ = EnumChildWindows(Some(hwnd), Some(collect), LPARAM(&mut list as *mut Vec<HWND> as isize));
    list
}

fn pid_of(hwnd: HWND) -> u32 {
    let mut pid = 0u32;
    unsafe { GetWindowThreadProcessId(hwnd, Some(&mut pid)) };
    pid
}

/// A window as the app is told of it. A Store app's frame (ApplicationFrameHost's) is the app inside it.
unsafe fn describe(hwnd: HWND, processes: &mut Processes) -> Map<String, Value> {
    let class = class_of(hwnd);
    let mut pid = pid_of(hwnd);
    if class == "ApplicationFrameWindow" {
        if let Some(core) = children(hwnd).into_iter().find(|&child| class_of(child) == "Windows.UI.Core.CoreWindow") {
            pid = pid_of(core);
        }
    }
    let process = processes.process(pid);
    let mut out = Map::new();
    out.insert("id".into(), json!(hwnd.0 as isize as i64));
    out.insert("pid".into(), json!(pid));
    out.insert("rect".into(), rect_json(frame_of(hwnd)));
    out.insert("title".into(), json!(title_of(hwnd)));
    out.insert("class".into(), json!(class));
    out.insert("exe".into(), json!(process.exe));
    out.insert("name".into(), json!(process.name));
    out.insert("own".into(), json!(processes.own(pid)));
    out.insert("elevated".into(), json!(process.elevated));
    out.insert("topmost".into(), json!(GetWindowLongPtrW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0 != 0));
    // A dialog's controls (class and id): the Run box is one (desktop/src/screen/windows.cjs).
    if class == "#32770" {
        let controls: Vec<Value> = children(hwnd).into_iter().map(|c| json!([class_of(c), GetDlgCtrlID(c)])).collect();
        out.insert("controls".into(), Value::Array(controls));
    }
    out
}

/// Every window shown, bottom to top.
unsafe fn window_list(processes: &mut Processes) -> Vec<Value> {
    let mut all: Vec<HWND> = Vec::new();
    let _ = EnumWindows(Some(collect), LPARAM(&mut all as *mut Vec<HWND> as isize));
    let mut out = Vec::new();
    for hwnd in all {
        if !IsWindowVisible(hwnd).as_bool() || IsIconic(hwnd).as_bool() || cloaked(hwnd) {
            continue;
        }
        let r = frame_of(hwnd);
        if r.right - r.left <= 1 || r.bottom - r.top <= 1 {
            continue;
        }
        out.push(Value::Object(describe(hwnd, processes)));
    }
    out.reverse();
    out
}

fn root(hwnd: HWND) -> HWND {
    let top = unsafe { GetAncestor(hwnd, GA_ROOT) };
    if top.is_invalid() { hwnd } else { top }
}

// ── Focus (UI Automation) ─────────────────────────────────────────────────

struct Automation(Option<IUIAutomation>);

impl Automation {
    fn get(&mut self) -> Option<&IUIAutomation> {
        if self.0.is_none() {
            let created: Option<IUIAutomation> = unsafe { CoCreateInstance(&CUIAutomation, None, CLSCTX_INPROC_SERVER) }.ok();
            if let Some(automation) = &created {
                // An app that does not answer holds nobody up for long.
                if let Ok(two) = automation.cast::<IUIAutomation2>() {
                    unsafe {
                        let _ = two.SetConnectionTimeout(1000);
                        let _ = two.SetTransactionTimeout(1000);
                    }
                }
            }
            self.0 = created;
        }
        self.0.as_ref()
    }
}

/// The foreground window (as `window`) and, with `element`, its focused element (UI Automation).
unsafe fn focused(processes: &mut Processes, automation: &mut Automation, element: bool) -> Map<String, Value> {
    let mut out = Map::new();
    let foreground = GetForegroundWindow();
    if foreground.is_invalid() {
        return out;
    }
    let top = root(foreground);
    out.insert("window".into(), Value::Object(describe(top, processes)));
    let thread = GetWindowThreadProcessId(foreground, None);
    let mut gui = GUITHREADINFO { cbSize: std::mem::size_of::<GUITHREADINFO>() as u32, ..Default::default() };
    if GetGUIThreadInfo(thread, &mut gui).is_ok() && !gui.hwndFocus.is_invalid() {
        out.insert("focusClass".into(), json!(class_of(gui.hwndFocus)));
    }
    if element {
        if let Some(focus) = automation.get().and_then(|a| a.GetFocusedElement().ok()) {
            out.insert("password".into(), json!(focus.CurrentIsPassword().map(|b| b.as_bool()).unwrap_or(false)));
            out.insert("elementClass".into(), json!(focus.CurrentClassName().map(|s| s.display().to_string()).unwrap_or_default()));
            out.insert("automationId".into(), json!(focus.CurrentAutomationId().map(|s| s.display().to_string()).unwrap_or_default()));
            out.insert("controlType".into(), json!(focus.CurrentControlType().map(|t| t.0).unwrap_or(0)));
            out.insert("framework".into(), json!(focus.CurrentFrameworkId().map(|s| s.display().to_string()).unwrap_or_default()));
            out.insert("elementPid".into(), json!(focus.CurrentProcessId().unwrap_or(0)));
            // Where the field is (a filled password stays painted over in agents' screenshots, whatever it shows).
            if let Ok(r) = focus.CurrentBoundingRectangle() {
                if r.right > r.left && r.bottom > r.top {
                    out.insert("elementRect".into(), rect_json(r));
                }
            }
            // What holds it (an address bar's edit sits inside the bar): class and automation id, nearest first.
            let mut around = Vec::new();
            if let Ok(walker) = automation.get().unwrap().ControlViewWalker() {
                let mut at: Option<IUIAutomationElement> = walker.GetParentElement(&focus).ok();
                while let Some(parent) = at.take() {
                    if around.len() == 8 { break; }
                    let class = parent.CurrentClassName().map(|s| s.display().to_string()).unwrap_or_default();
                    let id = parent.CurrentAutomationId().map(|s| s.display().to_string()).unwrap_or_default();
                    around.push(json!([class, id]));
                    at = walker.GetParentElement(&parent).ok();
                }
            }
            out.insert("around".into(), Value::Array(around));
        }
    }
    out
}

// ── Pixels ────────────────────────────────────────────────────────────────

fn screen_size() -> (i32, i32) {
    unsafe { (GetSystemMetrics(SM_CXSCREEN), GetSystemMetrics(SM_CYSCREEN)) }
}

/// The primary display, top-down BGRA (the screen's DC, with layered windows: CAPTUREBLT).
unsafe fn capture() -> Result<(i32, i32, Vec<u8>), String> {
    let (width, height) = screen_size();
    if width <= 0 || height <= 0 {
        return Err("no screen to capture".into());
    }
    let screen = GetDC(None);
    if screen.is_invalid() {
        return Err("no screen to capture (is it locked?)".into());
    }
    let memory = CreateCompatibleDC(Some(screen));
    let mut info = BITMAPINFO::default();
    info.bmiHeader = BITMAPINFOHEADER {
        biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
        biWidth: width,
        biHeight: -height,
        biPlanes: 1,
        biBitCount: 32,
        biCompression: BI_RGB.0,
        ..Default::default()
    };
    let mut bits = std::ptr::null_mut();
    let result = match CreateDIBSection(Some(memory), &info, DIB_RGB_COLORS, &mut bits, None, 0) {
        Err(error) => Err(format!("could not make a bitmap: {error}")),
        Ok(bitmap) => {
            let previous = SelectObject(memory, HGDIOBJ(bitmap.0));
            let copied = BitBlt(memory, 0, 0, width, height, Some(screen), 0, 0, SRCCOPY | CAPTUREBLT);
            let pixels = std::slice::from_raw_parts(bits as *const u8, (width * height * 4) as usize).to_vec();
            SelectObject(memory, previous);
            let _ = DeleteObject(HGDIOBJ(bitmap.0));
            copied.map(|_| (width, height, pixels)).map_err(|error| format!("could not read the screen (is it locked?): {error}"))
        }
    };
    let _ = DeleteDC(memory);
    ReleaseDC(None, screen);
    result
}

// ── Input ─────────────────────────────────────────────────────────────────

fn mouse(flags: MOUSE_EVENT_FLAGS, dx: i32, dy: i32, data: i32) -> INPUT {
    INPUT {
        r#type: INPUT_MOUSE,
        Anonymous: INPUT_0 { mi: MOUSEINPUT { dx, dy, mouseData: data as u32, dwFlags: flags, time: 0, dwExtraInfo: MARK } },
    }
}

fn keyboard(vk: u16, scan: u16, flags: KEYBD_EVENT_FLAGS) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 { ki: KEYBDINPUT { wVk: VIRTUAL_KEY(vk), wScan: scan, dwFlags: flags, time: 0, dwExtraInfo: MARK } },
    }
}

/// All of one action's events at once: nothing of the person's comes between them.
fn post(inputs: &[INPUT]) -> Result<(), String> {
    let sent = unsafe { SendInput(inputs, std::mem::size_of::<INPUT>() as i32) };
    if sent as usize != inputs.len() {
        // Windows drops input to a window above the person's apps, or while the screen is locked or a secure
        // desktop (an administrator prompt) is up.
        return Err("Windows did not take the input (a window running as administrator, or a locked screen)".into());
    }
    Ok(())
}

/// The keyboard layout of the foreground window's thread: the one the person types with there.
fn layout() -> HKL {
    unsafe { GetKeyboardLayout(GetWindowThreadProcessId(GetForegroundWindow(), None)) }
}

fn press(key: Key, up: bool, hkl: HKL) -> INPUT {
    let scan = unsafe { MapVirtualKeyExW(key.vk as u32, MAPVK_VK_TO_VSC_EX, Some(hkl)) };
    let mut flags = KEYBD_EVENT_FLAGS(0);
    if key.extended || scan & 0xE000 == 0xE000 {
        flags |= KEYEVENTF_EXTENDEDKEY;
    }
    if up {
        flags |= KEYEVENTF_KEYUP;
    }
    keyboard(key.vk, (scan & 0xFF) as u16, flags)
}

/// A chord: modifiers held, the key tapped, released in reverse. A character names its key on the person's layout,
/// with the modifiers the layout needs for it (`ctrl+plus` on a US keyboard is ctrl+shift+=).
fn chord(syms: &[u32]) -> Result<(), String> {
    let hkl = layout();
    let mut mods: Vec<Key> = Vec::new();
    let mut main: Option<Key> = None;
    for &sym in syms {
        if let Some(m) = keys::modifier(sym) {
            mods.push(m);
        } else if let Some(k) = keys::named(sym) {
            main = Some(k);
        } else {
            let ch = keys::keysym_char(sym).ok_or_else(|| format!("no key for keysym {sym}"))?;
            let mut units = [0u16; 2];
            let units = ch.encode_utf16(&mut units);
            let found = if units.len() == 1 { unsafe { VkKeyScanExW(units[0], hkl) } } else { -1 };
            if found == -1 {
                return Err(format!("no key types {ch} on this keyboard layout"));
            }
            let (vk, shifts) = ((found as u16) & 0xFF, ((found as u16) >> 8) & 0xFF);
            for (bit, vk) in [(1, 0x10), (2, 0x11), (4, 0x12)] {
                if shifts & bit != 0 && !mods.iter().any(|m| m.vk == vk) {
                    mods.push(Key { vk, extended: false });
                }
            }
            main = Some(Key { vk, extended: false });
        }
    }
    let mut inputs: Vec<INPUT> = mods.iter().map(|&m| press(m, false, hkl)).collect();
    if let Some(key) = main {
        inputs.push(press(key, false, hkl));
        inputs.push(press(key, true, hkl));
    }
    inputs.extend(mods.iter().rev().map(|&m| press(m, true, hkl)));
    post(&inputs)
}

/// Text as itself (Unicode input: whatever the layout, Caps Lock or a held key), but a new line is Enter and a tab Tab.
fn type_text(text: &str) -> Result<(), String> {
    let hkl = layout();
    let mut inputs = Vec::new();
    for ch in text.chars() {
        match ch {
            '\n' | '\r' => inputs.extend([press(Key { vk: 0x0D, extended: false }, false, hkl), press(Key { vk: 0x0D, extended: false }, true, hkl)]),
            '\t' => inputs.extend([press(Key { vk: 0x09, extended: false }, false, hkl), press(Key { vk: 0x09, extended: false }, true, hkl)]),
            _ => {
                let mut units = [0u16; 2];
                for &unit in ch.encode_utf16(&mut units).iter() {
                    inputs.push(keyboard(0, unit, KEYEVENTF_UNICODE));
                    inputs.push(keyboard(0, unit, KEYEVENTF_UNICODE | KEYEVENTF_KEYUP));
                }
            }
        }
    }
    post(&inputs)
}

fn move_to(x: i32, y: i32) -> Result<(), String> {
    let (width, height) = screen_size();
    post(&[mouse(MOUSEEVENTF_MOVE | MOUSEEVENTF_ABSOLUTE, keys::absolute(x, width), keys::absolute(y, height), 0)])
}

fn button(name: &str, down: bool) -> Result<(), String> {
    let flags = match (name, down) {
        ("left", true) => MOUSEEVENTF_LEFTDOWN,
        ("left", false) => MOUSEEVENTF_LEFTUP,
        ("right", true) => MOUSEEVENTF_RIGHTDOWN,
        ("right", false) => MOUSEEVENTF_RIGHTUP,
        ("middle", true) => MOUSEEVENTF_MIDDLEDOWN,
        ("middle", false) => MOUSEEVENTF_MIDDLEUP,
        _ => return Err(format!("no button {name}")),
    };
    post(&[mouse(flags, 0, 0, 0)])
}

fn wheel(direction: &str, clicks: i32) -> Result<(), String> {
    let (horizontal, delta) = keys::wheel(direction).ok_or_else(|| format!("no direction {direction}"))?;
    let flags = if horizontal { MOUSEEVENTF_HWHEEL } else { MOUSEEVENTF_WHEEL };
    let inputs: Vec<INPUT> = (0..clicks.max(1)).map(|_| mouse(flags, 0, 0, delta)).collect();
    post(&inputs)
}

// ── The person's own input ────────────────────────────────────────────────

const PERSON_INPUT: u8 = 1;
const PERSON_ESCAPE: u8 = 2;

/// What a hook saw of the person: the app is told which device, and whether another program made it up (injected):
/// that is the person's too (a remote-desktop tool, an on-screen keyboard), but worth knowing when it surprises.
struct Seen {
    what: u8,
    keys: bool,
    injected: bool,
    extra: usize,
}

static SAW: OnceLock<mpsc::Sender<Seen>> = OnceLock::new();
static LAST_TOLD: AtomicU64 = AtomicU64::new(0);
static WATCHING: AtomicBool = AtomicBool::new(false);

/// The hooks only send on a channel: Windows holds up every mouse move and key on the computer until a low-level
/// hook returns (and drops a hook that takes too long), so they never wait on the pipe.
fn saw(seen: Seen) {
    if seen.what == PERSON_INPUT {
        let now = unsafe { GetTickCount64() };
        if now.saturating_sub(LAST_TOLD.load(Ordering::Relaxed)) < 100 {
            return;
        }
        LAST_TOLD.store(now, Ordering::Relaxed);
    }
    if let Some(sender) = SAW.get() {
        let _ = sender.send(seen);
    }
}

const LLMHF_INJECTED: u32 = 0x01;
const LLKHF_INJECTED: u32 = 0x10;

unsafe extern "system" fn mouse_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let event = &*(lparam.0 as *const MSLLHOOKSTRUCT);
        if event.dwExtraInfo != MARK {
            saw(Seen { what: PERSON_INPUT, keys: false, injected: event.flags & LLMHF_INJECTED != 0, extra: event.dwExtraInfo });
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

unsafe extern "system" fn keyboard_hook(code: i32, wparam: WPARAM, lparam: LPARAM) -> LRESULT {
    if code == HC_ACTION as i32 {
        let event = &*(lparam.0 as *const KBDLLHOOKSTRUCT);
        if event.dwExtraInfo != MARK {
            let injected = event.flags.0 & LLKHF_INJECTED != 0;
            let down = wparam.0 as u32 == WM_KEYDOWN || wparam.0 as u32 == WM_SYSKEYDOWN;
            if down && event.vkCode == 0x1B {
                saw(Seen { what: PERSON_ESCAPE, keys: true, injected, extra: event.dwExtraInfo });
            }
            saw(Seen { what: PERSON_INPUT, keys: true, injected, extra: event.dwExtraInfo });
        }
    }
    CallNextHookEx(None, code, wparam, lparam)
}

fn watch(app: u32) -> Result<(), String> {
    if WATCHING.swap(true, Ordering::SeqCst) {
        return Ok(());
    }
    let (sender, heard) = mpsc::channel::<Seen>();
    let _ = SAW.set(sender);
    std::thread::spawn(move || {
        for seen in heard {
            send(
                json!({ "event": if seen.what == PERSON_ESCAPE { "escape" } else { "input" }, "device": if seen.keys { "keys" } else { "mouse" },
                        "injected": seen.injected, "extra": seen.extra }),
                None,
            );
        }
    });
    let (ready, started) = mpsc::channel::<Result<(), String>>();
    std::thread::spawn(move || unsafe {
        let module = GetModuleHandleW(PCWSTR::null()).ok().map(|m| m.into());
        let hooks = SetWindowsHookExW(WH_MOUSE_LL, Some(mouse_hook), module, 0)
            .and_then(|_| SetWindowsHookExW(WH_KEYBOARD_LL, Some(keyboard_hook), module, 0));
        let _ = ready.send(hooks.map(|_| ()).map_err(|error| format!("could not watch the keyboard and mouse: {error}")));
        // Low-level hooks are called on this thread, through its message loop.
        let mut message = MSG::default();
        while GetMessageW(&mut message, None, 0, 0).as_bool() {}
    });
    started.recv().map_err(|_| "the watch did not start".to_string())??;
    watch_raised(app);
    Ok(())
}

/// While a window running as administrator has the keyboard, Windows keeps the person's keys (Esc too) from the hooks
/// (their mouse still reaches them over other windows): the app is told, so the pill can say so.
fn watch_raised(app: u32) {
    std::thread::spawn(move || {
        let mut processes = Processes::new(app);
        let mut told: Option<bool> = None;
        loop {
            processes.fresh();
            let foreground = unsafe { GetForegroundWindow() };
            let raised = !foreground.is_invalid() && processes.process(pid_of(root(foreground))).elevated;
            if told != Some(raised) {
                told = Some(raised);
                send(json!({ "event": if raised { "secure-on" } else { "secure-off" } }), None);
            }
            std::thread::sleep(std::time::Duration::from_millis(500));
        }
    });
}

// ── Requests ──────────────────────────────────────────────────────────────

fn number(message: &Value, name: &str) -> Result<i32, String> {
    message.get(name).and_then(Value::as_f64).map(|v| v.round() as i32).ok_or_else(|| format!("needs {name}"))
}

fn handle(message: &Value, processes: &mut Processes, automation: &mut Automation, app: u32) {
    let id = message.get("id").cloned().unwrap_or(json!(0));
    let ok = |result: Map<String, Value>, bytes: Option<&[u8]>| {
        let mut result = result;
        result.insert("id".into(), id.clone());
        result.insert("ok".into(), json!(true));
        send(Value::Object(result), bytes);
    };
    let fail = |error: String| send(json!({ "id": id.clone(), "ok": false, "error": error }), None);
    let object = |value: Value| match value {
        Value::Object(map) => map,
        _ => Map::new(),
    };
    processes.fresh();
    let op = message.get("op").and_then(Value::as_str).unwrap_or("");
    let done: Result<(), String> = (|| unsafe {
        match op {
            "hello" => ok(object(json!({ "screen": true, "accessibility": true, "pid": GetCurrentProcessId() })), None),
            "size" => {
                let (width, height) = screen_size();
                ok(object(json!({ "width": width, "height": height })), None)
            }
            "frame" => {
                let (width, height, pixels) = capture()?;
                ok(object(json!({ "width": width, "height": height })), Some(&pixels))
            }
            "windows" => ok(object(json!({ "windows": window_list(processes) })), None),
            "focused" => ok(focused(processes, automation, message.get("element").and_then(Value::as_bool).unwrap_or(false)), None),
            "at" => {
                let point = POINT { x: number(message, "x")?, y: number(message, "y")? };
                let hit = WindowFromPoint(point);
                let found = if hit.is_invalid() { Value::Null } else { Value::Object(describe(root(hit), processes)) };
                ok(object(json!({ "window": found })), None)
            }
            "pointer" => {
                let mut p = POINT::default();
                GetCursorPos(&mut p).map_err(|e| e.to_string())?;
                ok(object(json!({ "x": p.x, "y": p.y })), None)
            }
            "move" => {
                move_to(number(message, "x")?, number(message, "y")?)?;
                ok(Map::new(), None)
            }
            "button" => {
                button(message.get("button").and_then(Value::as_str).unwrap_or(""), message.get("down").and_then(Value::as_bool).unwrap_or(false))?;
                ok(Map::new(), None)
            }
            "wheel" => {
                let clicks = message.get("clicks").and_then(Value::as_i64).unwrap_or(1) as i32;
                wheel(message.get("direction").and_then(Value::as_str).unwrap_or("down"), clicks)?;
                ok(Map::new(), None)
            }
            "chord" => {
                let syms: Vec<u32> =
                    message.get("keysyms").and_then(Value::as_array).map(|a| a.iter().filter_map(Value::as_u64).map(|v| v as u32).collect()).unwrap_or_default();
                chord(&syms)?;
                ok(Map::new(), None)
            }
            "type" => {
                type_text(message.get("text").and_then(Value::as_str).unwrap_or(""))?;
                ok(Map::new(), None)
            }
            "watch" => {
                watch(app)?;
                ok(Map::new(), None)
            }
            other => return Err(format!("unknown op {other}")),
        }
        Ok(())
    })();
    if let Err(error) = done {
        fail(error);
    }
}

pub fn run() {
    unsafe {
        // Pixels, not scaled points: the capture, the windows and the pointer in one coordinate space.
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        let _ = CoInitializeEx(None, COINIT_MULTITHREADED);
    }
    let app = std::env::args().nth(1).and_then(|a| a.parse::<u32>().ok()).unwrap_or_else(|| {
        let me = unsafe { GetCurrentProcessId() };
        unsafe { parents() }.get(&me).copied().unwrap_or(0)
    });
    let mut processes = Processes::new(app);
    let mut automation = Automation(None);
    // One request at a time, in order; the app closing stdin (it quit, or turned the screen off) ends the helper.
    for line in std::io::stdin().lock().lines() {
        let Ok(line) = line else { break };
        let Ok(message) = serde_json::from_str::<Value>(&line) else { continue };
        handle(&message, &mut processes, &mut automation, app);
    }
}
