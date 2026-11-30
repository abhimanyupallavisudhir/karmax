/** The OpenCode release a remote world runs, paired with this control plane the
 * way Claude Code is paired with the Agent SDK (`claudeCodeVersion`) and Codex
 * with `CODEX_VERSION`. 1.18.35 is the release the live tests ran against: ACP
 * protocol 1 with session resume/fork/list, image prompts, and
 * `export`/`import` keeping session ids (remote-acp.ts). Bump it only with
 * `KARMAX_RUN_LIVE=1 npx vitest run tests/remote-acp-live.test.ts` passing. */
export const OPENCODE_VERSION = '1.18.35';
export const OPENCODE_PACKAGE = `opencode-ai@${OPENCODE_VERSION}`;

/** Kimi Code, the Kimi Code plan's own CLI (`kimi acp`), behind the
 * `kimi-code-login` flag. 2.8.1 advertises ACP load/resume/fork/list, image
 * prompts and HTTP MCP (checked 2026-11-30). The host runs it to sign in and
 * renew (`kimi login`); turns run it in their world. */
export const KIMI_CODE_VERSION = '2.8.1';
export const KIMI_CODE_PACKAGE = `@moonshot-ai/kimi-code@${KIMI_CODE_VERSION}`;

/** Antigravity CLI (`agy acp`), behind the `antigravity-login` flag. It is not
 * on npm: Google publishes one native build per platform, which the host and
 * sandboxes fetch from Google's bucket and check against the sha512 Google's
 * release manifest gives (`antigravity.google/cli/install.sh` reads the same
 * manifest). 1.5.20 advertises ACP load/resume/list/close and image prompts,
 * not fork (checked 2026-11-30). Each archive holds one binary, `antigravity`. */
export const ANTIGRAVITY_VERSION = '1.5.20';
const ANTIGRAVITY_RELEASE = `https://storage.googleapis.com/antigravity-public/antigravity-cli/${ANTIGRAVITY_VERSION}-6722198040346624`;
export const ANTIGRAVITY_BUILDS: Readonly<Record<string, { url: string; sha512: string }>> = {
  'linux-x64': { url: `${ANTIGRAVITY_RELEASE}/linux-x64/cli_linux_x64.tar.gz`,
    sha512: '18f3e9fde2aa605762b1b0950915fa6675ec19c2fbc207119ef20b1e8ff02ff6a85e5c7b90e3db44004127dc32bd0b5da717284624d339b7c559a143a30f2f4c' },
  'linux-arm64': { url: `${ANTIGRAVITY_RELEASE}/linux-arm/cli_linux_arm64.tar.gz`,
    sha512: '03b1ead36217ab57eb10ab7ddeb2957133da12011b8b579786419a35c51a94757a66240af2cbd0e6de20a29020f9c8447d46baf8e812330f3f351e247f3755df' },
  'linux-x64-musl': { url: `${ANTIGRAVITY_RELEASE}/linux-x64-musl/cli_linux_x64_musl.tar.gz`,
    sha512: '0d25dec7e1dc0cb27ad18bafcf9ed49a8989f6c5d2449e39f41ea68ec174aaeb841ca8d1164c7615a1fd390bd629f35963d27ff1f9008c31aef85052d4b69b33' },
  'linux-arm64-musl': { url: `${ANTIGRAVITY_RELEASE}/linux-arm-musl/cli_linux_arm64_musl.tar.gz`,
    sha512: 'f474818339e97175d43f31a543bd700f5614ca1b6dfae7794677ecbcd2ab355a2ac1baef9e4294e11f1af33dc219d0d83cd88738d36201c3b5e8ee25c520c645' },
  'darwin-x64': { url: `${ANTIGRAVITY_RELEASE}/darwin-x64/cli_mac_x64.tar.gz`,
    sha512: '3f273dbc3c672ca1b60e70eb817518cad09a382c5db4b418bb9d58ac2a791e0a07be4983a14a8f85ec008c64d2bdb620a7f2be55a6e763a3d69489bf7402472a' },
  'darwin-arm64': { url: `${ANTIGRAVITY_RELEASE}/darwin-arm/cli_mac_arm64.tar.gz`,
    sha512: '06e86a6cf6d7a23b81228675603bd7550bdb5d491d78fb01100dad8880b07e87435c40f636399bf3437ab377712d5d35f180041c7324b8a1c4860428e60779c0' },
};
