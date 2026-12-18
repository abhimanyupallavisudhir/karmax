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

/** Opens Explorer on `folder` in Details, maximized and in front, and saves the whole screen to `out` (PNG). */
const SHOOT = String.raw`
param([string]$folder, [string]$out)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms, System.Drawing
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class TavyaWin {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr window, int how);
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr window); }'
$shell = New-Object -ComObject Shell.Application
Start-Process explorer.exe -ArgumentList ('"' + $folder + '"')
$deadline = (Get-Date).AddSeconds(45); $window = $null
while (-not $window -and (Get-Date) -lt $deadline) {
  Start-Sleep -Milliseconds 500
  $window = @($shell.Windows()) | Where-Object { try { $_.Document.Folder.Self.Path -eq $folder } catch { $false } } | Select-Object -First 1
}
if (-not $window) { throw "no Explorer window on $folder" }
try { $window.Document.CurrentViewMode = 4 } catch {}
[TavyaWin]::ShowWindow([IntPtr]$window.HWND, 3) | Out-Null
[TavyaWin]::SetForegroundWindow([IntPtr]$window.HWND) | Out-Null
Start-Sleep -Seconds 4
$screen = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds
$picture = New-Object System.Drawing.Bitmap $screen.Width, $screen.Height
$graphics = [System.Drawing.Graphics]::FromImage($picture)
$graphics.CopyFromScreen($screen.Location, [System.Drawing.Point]::Empty, $screen.Size)
$picture.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
try { $window.Quit() } catch {}
Write-Output ('{"width":' + $screen.Width + ',"height":' + $screen.Height + '}')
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
    const folders = fs.mkdtempSync(path.join(os.homedir(), 'tavya-store-'));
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
        try { resolve(JSON.parse(String(stdout).trim().split('\n').pop()!)); } catch { reject(new Error(`${error?.message}\n${stdout}\n${stderr}`)); }
      }));
    console.log(`[store-screens] ${out}: ${JSON.stringify(size)}`);
    expect(fs.statSync(out).size).toBeGreaterThan(20_000);
  }, 300_000);
});
