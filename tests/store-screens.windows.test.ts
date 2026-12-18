import { afterEach, describe, expect, it } from 'vitest';
import { execFile, spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { capsOf, projectFilesFixture } from './helpers/project-files-fixture.js';
import { DEMO_FILES } from './helpers/demo-organization.js';

// The Microsoft Store's File Explorer picture (desktop/store/README.md § Screenshots): a project of the invented demo
// organization (Harbor Studio's Research, tests/helpers/demo-organization.ts: never real data) in File Explorer through
// tavya in File Explorer, on a real Windows (desktop.yml's windows job) — a few files opened (downloaded), one folder
// kept on this device, the rest placeholders — then Explorer shot at the screen's size.
// The project (its data at the top level, as a person's own files are) is checked everywhere; the picture is taken only
// on Windows with TAVYA_STORE_SHOTS (the folder the PNG goes to) and TAVYA_FILES_EXE (or desktop/sync's release build).

const exe = process.env.TAVYA_FILES_EXE ?? path.resolve('desktop/sync/target/release/tavya-files.exe');
const OUT = process.env.TAVYA_STORE_SHOTS ? path.resolve(process.env.TAVYA_STORE_SHOTS) : '';
const shoots = process.platform === 'win32' && !!OUT && fs.existsSync(exe);

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function until<T>(what: string, check: () => T | Promise<T>, ms = 60_000): Promise<T> {
  const started = Date.now();
  for (;;) {
    try { const value = await check(); if (value) return value; } catch {}
    if (Date.now() - started > ms) throw new Error(`${what}: not within ${ms / 1000}s`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * Opens Explorer on the project's sync root as people see it (its node in the navigation pane, "Research · tavya", else
 * the folder), in Details with the Status column (online-only, available, always kept), maximized and in front, and
 * saves the whole screen to `out` (PNG). WSL's "Linux" node is taken out of the pane (the runner has it; people mostly
 * don't).
 */
const SHOOT = String.raw`
param([string]$folder, [string]$out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition @'
using System; using System.Runtime.InteropServices;
public static class TavyaWin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window);
  [StructLayout(LayoutKind.Sequential)] public struct PROPERTYKEY { public Guid fmtid; public uint pid; public PROPERTYKEY(string f, uint p) { fmtid = new Guid(f); pid = p; } }
  [ComImport, Guid("6d5140c1-7436-11ce-8034-00aa006009fa"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IServiceProvider { [PreserveSig] int QueryService(ref Guid sid, ref Guid iid, out IntPtr result); }
  [ComImport, Guid("000214E2-0000-0000-C000-000000000046"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellBrowser {
    [PreserveSig] int GetWindow(out IntPtr w); [PreserveSig] int ContextSensitiveHelp(int on);
    [PreserveSig] int InsertMenusSB(IntPtr a, IntPtr b); [PreserveSig] int SetMenuSB(IntPtr a, IntPtr b, IntPtr c);
    [PreserveSig] int RemoveMenusSB(IntPtr a); [PreserveSig] int SetStatusTextSB(IntPtr a); [PreserveSig] int EnableModelessSB(int on);
    [PreserveSig] int TranslateAcceleratorSB(IntPtr a, ushort b); [PreserveSig] int BrowseObject(IntPtr a, uint b);
    [PreserveSig] int GetViewStateStream(uint a, out IntPtr b); [PreserveSig] int GetControlWindow(uint a, out IntPtr b);
    [PreserveSig] int SendControlMsg(uint a, uint b, IntPtr c, IntPtr d, IntPtr e); [PreserveSig] int QueryActiveShellView(out IntPtr view); }
  [ComImport, Guid("D8EC27BB-3F3B-4042-B10A-4ACFD924D453"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IColumnManager {
    [PreserveSig] int SetColumnInfo(IntPtr key, IntPtr info); [PreserveSig] int GetColumnInfo(IntPtr key, IntPtr info);
    [PreserveSig] int GetColumnCount(uint flags, out uint count);
    [PreserveSig] int GetColumns(uint flags, [Out, MarshalAs(UnmanagedType.LPArray)] PROPERTYKEY[] keys, uint count);
    [PreserveSig] int SetColumns([In, MarshalAs(UnmanagedType.LPArray)] PROPERTYKEY[] keys, uint visible); }
  // Name, Status (System.StorageProviderUIStatus), Date modified, Type, Size.
  public static string Columns(object window) {
    try {
      Guid sid = new Guid("4C96BE40-915C-11CF-99D3-00AA004AE837"), iid = typeof(IShellBrowser).GUID; IntPtr browser, view;
      int hr = ((IServiceProvider)window).QueryService(ref sid, ref iid, out browser); if (hr != 0) return "QueryService " + hr;
      hr = ((IShellBrowser)Marshal.GetObjectForIUnknown(browser)).QueryActiveShellView(out view); if (hr != 0) return "QueryActiveShellView " + hr;
      const string core = "B725F130-47EF-101A-A5F1-02608C9EEBAC";
      PROPERTYKEY[] keys = { new PROPERTYKEY(core, 10), new PROPERTYKEY("E77E90DF-6271-4F5B-834F-2DD1F245DDA4", 2),
        new PROPERTYKEY(core, 14), new PROPERTYKEY(core, 4), new PROPERTYKEY(core, 12) };
      return "SetColumns " + ((IColumnManager)Marshal.GetObjectForIUnknown(view)).SetColumns(keys, (uint)keys.Length);
    } catch (Exception e) { return e.GetType().Name + ": " + e.Message; }
  }
}
'@
$linux = 'HKCU:\Software\Classes\CLSID\{B2B4A4D1-2754-4140-A2EB-9A76D9D7CDC6}'
New-Item -Path $linux -Force | Out-Null
New-ItemProperty -Path $linux -Name 'System.IsPinnedToNameSpaceTree' -Value 0 -PropertyType DWord -Force | Out-Null
$shell = New-Object -ComObject Shell.Application
@($shell.Windows()) | ForEach-Object { try { $_.Quit() } catch {} }
$node = Get-ChildItem 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\Desktop\NameSpace' -ErrorAction SilentlyContinue |
  Where-Object { (Get-ItemProperty ('HKCU:\Software\Classes\CLSID\' + $_.PSChildName) -ErrorAction SilentlyContinue).'(default)' -like 'Research*' } |
  Select-Object -First 1
$target = if ($node) { 'shell:::' + $node.PSChildName } else { $folder }
[Console]::Error.WriteLine("opening $target")
Start-Process explorer.exe -ArgumentList ('"' + $target + '"')
$deadline = (Get-Date).AddSeconds(45); $window = $null
while (-not $window -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  $window = @($shell.Windows()) | Where-Object { try { $_.LocationName -like 'Research*' -or $_.Document.Folder.Self.Path -eq $folder } catch { $false } } | Select-Object -First 1
}
if (-not $window) { throw "no Explorer window on $target" }
try { $window.Document.CurrentViewMode = 4 } catch {}
Start-Sleep -Seconds 1
$columns = [TavyaWin]::Columns($window) -replace '["\\]', "'"
[Console]::Error.WriteLine("columns: $columns")
[TavyaWin]::ShowWindow([IntPtr]$window.HWND, 3) | Out-Null
[TavyaWin]::SetForegroundWindow([IntPtr]$window.HWND) | Out-Null
Start-Sleep -Seconds 4
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$picture = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
$graphics = [System.Drawing.Graphics]::FromImage($picture)
$graphics.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$picture.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
try { $window.Quit() } catch {}
Write-Output ('{"width":' + $screen.Width + ',"height":' + $screen.Height + ',"target":"' + ($target -replace '\\', '/') + '","columns":"' + $columns + '"}')
`;

describe('the Microsoft Store picture of tavya in File Explorer', () => {
  it('a demo project with its files at the top level, shot in File Explorer on Windows', async () => {
    const corpus = Object.entries(DEMO_FILES).map(([file, text]) => ({ path: file, data: Buffer.from(text) }));
    // Two repositories, so the data sits at the project's top level (as Files shows a person's own files).
    const f = await projectFilesFixture(cleanups, { repositories: ['notes'], dataPath: '.', corpus });
    const token = await f.tokenFor(capsOf('maintainer') as string[]);
    const listing = await (await fetch(`${f.server.url}/api/projects/${f.project.id}/files?path=`, { headers: { authorization: `Bearer ${token}` } })).json();
    const names = JSON.stringify(listing);
    for (const name of ['interviews', 'brand', 'contracts', 'pricing', 'README.md']) expect(names).toContain(name);
    if (!shoots) return;

    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'tavya-files-home-'));
    const folders = path.join(os.homedir(), 'tavya');
    fs.rmSync(folders, { recursive: true, force: true });
    fs.mkdirSync(folders);
    const env = { ...process.env, TAVYA_FILES_HOME: home, TAVYA_FILES_FOLDERS: folders };
    const helper = (args: string[], input = '') => new Promise<any>((resolve, reject) => {
      const child = execFile(exe, args, { env, timeout: 120_000 }, (error, stdout, stderr) => {
        try { resolve(JSON.parse(String(stdout).trim().split('\n').pop()!)); } catch { reject(new Error(`${error?.message}\n${stdout}\n${stderr}`)); }
      });
      child.stdin!.end(input);
    });
    let provider: ChildProcess | undefined;
    cleanups.push(async () => {
      await helper(['uninstall']).catch(() => {});
      provider?.kill();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(folders, { recursive: true, force: true });
    });
    const added = await helper(['add', '--project', f.project.id, '--name', 'Research', '--server', f.server.url, '--device', 'Harbor laptop'], token);
    const root = added.folder as string;
    provider = spawn(exe, ['run'], { env, stdio: 'ignore' });
    await until('the provider connects', async () => (await helper(['status'])).roots?.[0]?.connected);
    const at = (p: string) => path.join(root, ...p.split('/'));
    const state = (p: string) => helper(['state', at(p)]);
    // Listed as placeholders; two files opened (downloaded); the brand folder kept on this device.
    for (const folder of ['', 'interviews', 'brand', 'contracts', 'pricing']) await fsp.readdir(at(folder));
    for (const file of ['README.md', 'pricing/notes.md']) await fsp.readFile(at(file));
    const attrib = (args: string[]) => new Promise<void>((resolve, reject) => execFile('attrib', args, (e) => (e ? reject(e) : resolve())));
    await attrib(['+P', at('brand')]);
    await attrib(['+P', path.join(at('brand'), '*'), '/S', '/D']);
    await until('downloaded and kept', async () => (await state('README.md')).offline === false && (await state('brand/logo.svg')).offline === false);
    expect(await state('interviews/summary.md')).toMatchObject({ placeholder: true, offline: true });

    fs.mkdirSync(OUT, { recursive: true });
    const script = path.join(home, 'shoot.ps1');
    fs.writeFileSync(script, SHOOT);
    const out = path.join(OUT, '1-file-explorer.png');
    const size = await new Promise<any>((resolve, reject) => execFile('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script, root, out],
      { timeout: 120_000 }, (error, stdout, stderr) => {
        console.log(`[store-screens] ${String(stderr).trim()}`);
        try { resolve(JSON.parse(String(stdout).trim().split('\n').pop()!)); } catch { reject(new Error(`${error?.message}\n${stdout}\n${stderr}`)); }
      }));
    console.log(`[store-screens] ${out}: ${JSON.stringify(size)}`);
    expect(fs.statSync(out).size).toBeGreaterThan(20_000);
  }, 300_000);
});
