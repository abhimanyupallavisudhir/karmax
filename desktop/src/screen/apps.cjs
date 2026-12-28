// What an agent may do in each window of a person's screen (wiki features/person-computer-use § What agents may do;
// CEO, 2026-12-27, on #1796's model): agents act freely. Three exceptions, judged here on the computer, where the
// window under each action is seen:
//   - blocked: tavya's own windows (an agent would approve its own requests) and the system's permission and
//     password prompts (polkit, keyrings, ssh-askpass, the desktop portals' consent dialogs) — never;
//   - browser: a web browser's window is hidden and refused; agents use person_browser, which knows each site;
//   - identity: an app holding the person's signed-in identity (mail and messages, banking and wallets, password
//     managers) works once the person lent it to agents (one request, once per app: #1796's identity request).
//     Terminals and command launchers are one such app, "Terminal" (CEO, 2026-12-27, amending the first rule): a
//     shell reads the keyring the session unlocked, the person's tavya sign-in with it, so lending it lends all
//     their account can do there. Only the person may lend it (the server routes that ask to them alone).
// Everything else is ordinary, Files apps included (CEO). Unknown apps are ordinary, as unknown sites are.
// Password fields are a fourth rule, judged on the focused element (accessibility), not here.
'use strict';

/** Browsers, by Linux desktop id (lowercased), executable or WM_CLASS, Mac bundle id or app name, and Windows exe. */
const BROWSERS = [
  'google-chrome', 'google-chrome-stable', 'google-chrome-beta', 'google-chrome-unstable', 'com.google.chrome', 'chrome', 'chromium', 'chromium-browser',
  'org.chromium.chromium', 'firefox', 'firefox-esr', 'org.mozilla.firefox', 'firefox_firefox', 'brave-browser', 'com.brave.browser', 'brave',
  'microsoft-edge', 'microsoft-edge-stable', 'com.microsoft.edge', 'msedge', 'vivaldi', 'vivaldi-stable', 'com.vivaldi.vivaldi', 'opera',
  'com.opera.opera', 'org.gnome.epiphany', 'epiphany', 'librewolf', 'io.gitlab.librewolf-community', 'waterfox', 'zen', 'app.zen_browser.zen',
  'floorp', 'one.ablaze.floorp', 'torbrowser', 'tor browser', 'org.torproject.torbrowser-launcher', 'falkon', 'org.kde.falkon', 'konqueror',
  'org.kde.konqueror', 'midori', 'qutebrowser', 'org.qutebrowser.qutebrowser', 'yandex-browser', 'thorium-browser', 'ungoogled-chromium',
  'io.github.ungoogled_software.ungoogled_chromium', 'mullvad-browser', 'com.apple.safari', 'safari', 'arc', 'company.thebrowser.browser',
  // Mac bundle ids and app names.
  'com.apple.safaritechnologypreview', 'com.google.chrome.canary', 'com.google.chrome.beta', 'com.google.chrome.dev', 'google chrome',
  'com.microsoft.edgemac', 'com.microsoft.edgemac.beta', 'microsoft edge', 'org.mozilla.firefoxdeveloperedition', 'org.mozilla.nightly',
  'com.operasoftware.opera', 'com.operasoftware.operagx', 'com.kagi.kagimacos', 'orion', 'com.duckduckgo.macos.browser', 'duckduckgo',
  'app.zen-browser.zen', 'net.mullvad.mullvadbrowser', 'org.torproject.torbrowser', 'com.sigmaos.sigmaos.macos', 'com.openai.atlas', 'company.thebrowser.dia',
  // Windows executables (each also without .exe, as the Linux names above): chrome, msedge, firefox, brave… are there.
  'iexplore', 'thorium', 'perplexity comet',
];

/** Terminals and command launchers, by the same kinds of ids: one identity app, `terminal` ("Terminal"). */
const TERMINALS = [
  'gnome-terminal', 'gnome-terminal-server', 'org.gnome.terminal', 'ptyxis', 'org.gnome.ptyxis', 'kgx', 'org.gnome.console', 'konsole',
  'org.kde.konsole', 'xterm', 'uxterm', 'rxvt', 'urxvt', 'rxvt-unicode', 'urxvtc', 'aterm', 'eterm', 'kitty', 'alacritty', 'org.alacritty.alacritty',
  'wezterm', 'wezterm-gui', 'org.wezfurlong.wezterm', 'foot', 'footclient', 'tilix', 'com.gexperts.tilix', 'terminator', 'xfce4-terminal',
  'mate-terminal', 'lxterminal', 'qterminal', 'terminology', 'blackbox', 'com.raggesilver.blackbox', 'st', 'st-256color', 'warp', 'warp-terminal',
  'dev.warp.warp', 'tabby', 'hyper', 'ghostty', 'com.mitchellh.ghostty', 'contour', 'rio', 'cool-retro-term', 'sakura', 'deepin-terminal',
  'io.elementary.terminal', 'guake', 'tilda', 'yakuake', 'org.kde.yakuake', 'extraterm', 'termius', 'waveterm', 'cosmic-term', 'com.system76.cosmicterm',
  // Command launchers: what they are given runs as the person.
  'krunner', 'org.kde.krunner', 'xfce4-appfinder', 'rofi', 'dmenu', 'ulauncher', 'albert', 'synapse', 'kupfer', 'gmrun', 'grun', 'wofi', 'fuzzel',
  'bemenu', 'tofi', 'lxpanel-run', 'mate-panel-run', 'xdg-terminal-exec', 'com.apple.terminal', 'com.googlecode.iterm2', 'windowsterminal.exe',
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe',
  // Mac: terminals, and what runs commands or scripts as the person (Spotlight and its kind run apps and shortcuts).
  'com.github.wez.wezterm', 'net.kovidgoyal.kitty', 'io.alacritty', 'org.alacritty', 'dev.warp.warp-stable', 'co.zeit.hyper', 'org.tabby',
  'com.apple.spotlight', 'spotlight', 'com.runningwithcrayons.alfred', 'com.raycast.macos', 'com.apple.scripteditor2', 'com.apple.automator',
  'com.apple.shortcuts', 'com.apple.shortcuts.droplet',
  // Windows: its terminals, and what runs commands as the person: the Run box (windows.cjs RUN_BOX), Start's search,
  // Task Manager (Run new task), PowerToys Run and its kind.
  'windows-run', 'wt.exe', 'openconsole.exe', 'wsl.exe', 'wslhost.exe', 'mintty.exe', 'powershell_ise.exe', 'bash.exe', 'searchhost.exe',
  'searchapp.exe', 'searchui.exe', 'startmenuexperiencehost.exe', 'taskmgr.exe', 'powertoys.powerlauncher.exe', 'flow.launcher.exe', 'wox.exe',
  'keypirinha.exe', 'listary.exe', 'everything.exe',
];
const TERMINAL = { key: 'terminal', name: 'Terminal' };

/** Apps holding the person's identity: the key the request names, and the words people see. */
const IDENTITY = [
  // Email and messages.
  ['thunderbird', 'Thunderbird'], ['org.mozilla.thunderbird', 'Thunderbird'], ['net.thunderbird.thunderbird', 'Thunderbird'], ['betterbird', 'Betterbird'],
  ['evolution', 'Evolution'], ['org.gnome.evolution', 'Evolution'], ['geary', 'Geary'], ['org.gnome.geary', 'Geary'], ['kmail', 'KMail'],
  ['org.kde.kmail2', 'KMail'], ['mailspring', 'Mailspring'], ['com.getmailspring.mailspring', 'Mailspring'], ['claws-mail', 'Claws Mail'],
  ['org.claws_mail.claws-mail', 'Claws Mail'], ['mutt', 'Mutt'], ['neomutt', 'NeoMutt'], ['protonmail-bridge', 'Proton Mail Bridge'], ['proton-mail', 'Proton Mail'],
  ['slack', 'Slack'], ['com.slack.slack', 'Slack'], ['discord', 'Discord'], ['com.discordapp.discord', 'Discord'], ['telegram-desktop', 'Telegram'],
  ['org.telegram.desktop', 'Telegram'], ['telegramdesktop', 'Telegram'], ['signal', 'Signal'], ['signal-desktop', 'Signal'], ['org.signal.signal', 'Signal'],
  ['whatsapp', 'WhatsApp'], ['whatsapp-for-linux', 'WhatsApp'], ['com.github.eneshecan.whatsappforlinux', 'WhatsApp'], ['zapzap', 'WhatsApp'],
  ['com.rtosta.zapzap', 'WhatsApp'], ['element', 'Element'], ['element-desktop', 'Element'], ['im.riot.riot', 'Element'], ['teams-for-linux', 'Teams'],
  ['com.github.isakhammer.teams-for-linux', 'Teams'], ['microsoft teams', 'Teams'], ['skype', 'Skype'], ['com.skype.client', 'Skype'], ['zoom', 'Zoom'],
  ['us.zoom.zoom', 'Zoom'], ['org.gnome.fractal', 'Fractal'], ['fractal', 'Fractal'], ['org.kde.neochat', 'NeoChat'], ['ferdium', 'Ferdium'],
  ['org.ferdium.ferdium', 'Ferdium'], ['franz', 'Franz'], ['rambox', 'Rambox'], ['caprine', 'Messenger'], ['com.sindresorhus.caprine', 'Messenger'],
  ['org.gnome.polari', 'Polari'], ['hexchat', 'HexChat'], ['io.github.hexchat', 'HexChat'], ['pidgin', 'Pidgin'], ['im.pidgin.pidgin', 'Pidgin'],
  ['dino', 'Dino'], ['im.dino.dino', 'Dino'], ['gajim', 'Gajim'], ['org.gajim.gajim', 'Gajim'], ['com.apple.mail', 'Mail'], ['com.apple.mobilesms', 'Messages'],
  ['outlook', 'Outlook'], ['com.microsoft.outlook', 'Outlook'],
  // Mac bundle ids.
  ['com.tinyspeck.slackmacgap', 'Slack'], ['com.hnc.discord', 'Discord'], ['ru.keepcoder.telegram', 'Telegram'], ['telegram', 'Telegram'],
  ['org.whispersystems.signal-desktop', 'Signal'], ['net.whatsapp.whatsapp', 'WhatsApp'], ['desktop.whatsapp', 'WhatsApp'],
  ['com.microsoft.teams2', 'Teams'], ['com.microsoft.teams', 'Teams'], ['us.zoom.xos', 'Zoom'], ['com.apple.facetime', 'FaceTime'],
  ['com.readdle.smartemail-mac', 'Spark'], ['com.superhuman.electron', 'Superhuman'], ['it.bloop.airmail2', 'Airmail'], ['im.riot.app', 'Element'],
  ['com.agilebits.onepassword7', '1Password'],
  // Windows executables (without .exe): the new Outlook, Mail and Calendar, Teams, Phone Link (the phone's messages).
  ['olk', 'Outlook'], ['hxoutlook', 'Mail'], ['ms-teams', 'Teams'], ['teams', 'Teams'], ['whatsapp.root', 'WhatsApp'], ['phoneexperiencehost', 'Phone Link'],
  ['keepass', 'KeePass'], ['proton mail', 'Proton Mail'], ['protonmail', 'Proton Mail'], ['proton pass', 'Proton Pass'],
  // Password managers and keyrings.
  ['1password', '1Password'], ['com.1password.1password', '1Password'], ['bitwarden', 'Bitwarden'], ['com.bitwarden.desktop', 'Bitwarden'],
  ['keepassxc', 'KeePassXC'], ['org.keepassxc.keepassxc', 'KeePassXC'], ['keepass2', 'KeePass'], ['org.gnome.seahorse.application', 'Passwords and Keys'],
  ['seahorse', 'Passwords and Keys'], ['org.kde.kwalletmanager5', 'KWallet'], ['kwalletmanager', 'KWallet'], ['kwalletmanager5', 'KWallet'],
  ['enpass', 'Enpass'], ['proton-pass', 'Proton Pass'], ['me.proton.pass', 'Proton Pass'], ['org.gnome.world.secrets', 'Secrets'], ['secrets', 'Secrets'],
  ['dashlane', 'Dashlane'], ['nordpass', 'NordPass'], ['com.apple.keychainaccess', 'Keychain Access'], ['com.apple.passwords', 'Passwords'],
  // Banking, payments and wallets.
  ['exodus', 'Exodus'], ['io.exodus.exodus', 'Exodus'], ['electrum', 'Electrum'], ['org.electrum.electrum', 'Electrum'], ['ledger live', 'Ledger Live'],
  ['ledger-live-desktop', 'Ledger Live'], ['com.ledgerhq.live', 'Ledger Live'], ['sparrow', 'Sparrow'], ['trezor-suite', 'Trezor Suite'],
  ['monero-wallet-gui', 'Monero'], ['org.getmonero.monero', 'Monero'], ['wasabi', 'Wasabi'], ['bitcoin-qt', 'Bitcoin Core'], ['org.bitcoincore.bitcoin-qt', 'Bitcoin Core'],
  ['feather', 'Feather'], ['atomic', 'Atomic Wallet'], ['gnucash', 'GnuCash'], ['org.gnucash.gnucash', 'GnuCash'], ['homebank', 'HomeBank'],
  ['moneydance', 'Moneydance'], ['kmymoney', 'KMyMoney'], ['org.kde.kmymoney', 'KMyMoney'], ['jameica', 'Jameica'], ['hibiscus', 'Hibiscus'],
].map(([key, name]) => ({ key, name }));
const IDENTITY_BY_KEY = new Map(IDENTITY.map((app) => [app.key, app.name]));
/** An app named for money or a wallet (a bank's own app) holds an identity too. */
const IDENTITY_WORDS = /\b(bank(ing)?|wallet|broker(age)?|crypto|bitcoin|ethereum|paypal|venmo|revolut|wise|n26|monzo)\b/i;

/** The system's permission and password prompts, by process or app id: never acted on. */
const SYSTEM_PROMPTS = [
  'polkit-gnome-authentication-agent-1', 'polkit-kde-authentication-agent-1', 'org.kde.polkit-kde-authentication-agent-1', 'lxpolkit', 'lxqt-policykit-agent',
  'polkit-mate-authentication-agent-1', 'mate-polkit', 'xfce-polkit', 'xfce4-polkit', 'polkit-agent-helper-1', 'pkexec', 'gcr-prompter', 'gcr4-ssh-askpass',
  'gnome-ssh-askpass', 'ssh-askpass', 'ssh-askpass-gnome', 'ksshaskpass', 'x11-ssh-askpass', 'pinentry', 'pinentry-gnome3', 'pinentry-gtk-2', 'pinentry-qt',
  'pinentry-qt5', 'pinentry-fltk', 'kdesu', 'kdesudo', 'gksu', 'gksudo', 'gnome-keyring-daemon', 'kwalletd5', 'kwalletd6', 'ksecretd',
  'xdg-desktop-portal', 'xdg-desktop-portal-gnome', 'xdg-desktop-portal-gtk', 'xdg-desktop-portal-kde', 'xdg-desktop-portal-wlr', 'xdg-desktop-portal-hyprland',
  'xdg-desktop-portal-lxqt', 'xdg-desktop-portal-xapp', 'org.freedesktop.impl.portal.desktop.gnome', 'org.freedesktop.impl.portal.desktop.kde',
  'gnome-initial-setup', 'org.gnome.shell.extensions', 'software-properties-gtk', 'update-manager', 'org.gnome.software',
  'com.apple.securityagent', 'securityagent', 'coreautha', 'com.apple.coreservicesuiagent', 'consent.exe', 'credentialuibroker.exe', 'userconsentverifier',
  // Mac: Touch ID and password sheets, the privacy consent prompts ("… would like to access …", Accessibility's).
  'com.apple.localauthentication.uiagent', 'localauthenticationremoteservice', 'com.apple.usernotificationcenter', 'usernotificationcenter',
  'com.apple.accessibility.universalaccessauthwarn', 'universalaccessauthwarn', 'com.apple.tccd', 'com.apple.coreautha',
  // Windows: the administrator prompt, sign-in and Windows Hello, the lock screen.
  'logonui.exe', 'lockapp.exe', 'credentialenrollmentmanager.exe', 'securityhealthhost.exe',
];

/** A tavya console page's title (web/app.js syncDocumentTitle: "… · tavya"), "tavya" its own segment, whatever a wrapper adds. */
const CONSOLE_TITLE = /(?:^|\s[·|•—–-]\s|^\(\d+\)\s)tavya(?:\.io)?(?:$|\s[·|•—–-]\s)/i;

const slug = (name) => String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
const norm = (value) => String(value ?? '').trim().toLowerCase().replace(/\.desktop$/, '');

/**
 * Judge a window from what the computer says of it: `ids` its app's possible ids (desktop id, flatpak or snap id,
 * WM_CLASS, executable name), `title`, `own` (one of tavya's own windows: its process is the app's), `prompt`
 * (the desktop shell says a system dialog is up there), `elevated` (Windows: it runs as administrator, above the
 * person's apps, so no input of theirs reaches it).
 * → {kind: 'ordinary' | 'browser' | 'identity' | 'blocked', key, name, why?}
 */
function judgeWindow({ ids = [], name, title = '', own = false, prompt = false, elevated = false } = {}) {
  const judged = judgeApp({ ids, name, title, own, prompt });
  if (!elevated || judged.kind === 'blocked') return judged;
  // Hidden still where the app would be (a browser run as administrator is a browser).
  return { kind: 'blocked', key: judged.key, name: judged.name, why: `${judged.name} runs as administrator: agents can’t act in it`,
    ...(judged.kind === 'browser' || judged.kind === 'identity' ? { hide: true } : {}) };
}

function judgeApp({ ids, name, title, own, prompt }) {
  const keys = [...new Set(ids.map(norm).filter(Boolean))];
  const key = keys[0] ?? norm(name) ?? '';
  const shown = name || title || key || 'this window';
  if (own) return { kind: 'blocked', key, name: 'tavya', why: 'That is tavya’s own window', hide: true };
  // tavya's console in a window that is no browser (a web-app wrapper, a PWA runtime we do not know): an agent's click
  // there would decide the person's requests as them, the very gate #1816 keeps for their signed-in browser.
  if (CONSOLE_TITLE.test(title)) return { kind: 'blocked', key, name: 'tavya', why: 'That is tavya’s console: requests are decided by the person', hide: true };
  if (prompt || keys.some((k) => SYSTEM_PROMPTS.includes(k) || k.startsWith('pinentry') || k.endsWith('askpass') || /polkit.*agent/.test(k)))
    return { kind: 'blocked', key, name: shown, why: 'That is a system permission or password prompt' };
  if (keys.some((k) => BROWSERS.includes(k))) return { kind: 'browser', key, name: shown };
  const identity = keys.find((k) => IDENTITY_BY_KEY.has(k));
  // One key per app whatever its packaging (a .deb's thunderbird, a Flatpak's org.mozilla.Thunderbird): a person lends it once.
  if (identity) return { kind: 'identity', key: slug(IDENTITY_BY_KEY.get(identity)), name: IDENTITY_BY_KEY.get(identity) };
  if (keys.some((k) => TERMINALS.includes(k))) return { kind: 'identity', ...TERMINAL };
  if (IDENTITY_WORDS.test(name || '') || keys.some((k) => IDENTITY_WORDS.test(k.replace(/[._-]+/g, ' ')))) return { kind: 'identity', key, name: shown };
  return { kind: 'ordinary', key, name: shown };
}

/** The identity request's subject for an app (the server's appSite). */
const appSite = (key) => `app:${norm(key)}`;

module.exports = { BROWSERS, TERMINALS, TERMINAL, IDENTITY, SYSTEM_PROMPTS, CONSOLE_TITLE, judgeWindow, appSite, norm };
