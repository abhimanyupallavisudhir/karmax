# What's new in the tavya app

Each release's notes, in the words of what you see. The release on GitHub (and tavya.io/download) shows the section for its version: desktop.yml refuses to release a version that has none here.

## 1.12.0

**A page waiting for your OK says so.** When an agent's page in the app's browser is stopped on its way to a site agents may not use, the tab now shows a short tavya page that names the site and why, instead of Chrome's "This page has been blocked by Chrome". Once the site is open to agents, the tab goes on to where it was heading by itself.

## 1.11.1

**Agents press a site's own buttons again.** Some sites build their buttons from parts (NatWest's online banking does), so the button's words sit in a separate piece the button only displays. An agent's click took those words for something covering the button and refused to press it. It now presses such a button, and still refuses one that something really covers.

## 1.11.0

**Agents sign in to your desktop apps without seeing the password.** When an agent uses your screen and needs to sign in to an app (Zoom, a VPN client…), tavya types the saved login from your vault itself: the password goes from tavya to this app and is typed into the app's password field, never through the agent. It is typed only into the app the login is for (its own site, such as zoom.us for Zoom, or the app named in the login's sites), only into a real password field, and never into a browser, a terminal or tavya. Afterwards the field stays covered in what the agent sees, and copying out of that window is refused for ten minutes.

**Bank sign-ins in the app's browser.** When a bank asks for "the 2nd, 4th and 6th digits of your PIN" or a letter of your memorable word, an agent types just those characters from your vault, one box or dropdown each, without seeing them. Each box stays blank in screenshots and in what the agent reads of the page.

**Answer from the notification.** On the Mac, a notification asking you something now has its answers as buttons (Allow / Deny, Approve, Confirm, Done…): press one and it's answered, without opening the task. Asked again or answered elsewhere, it says so; anything that needs more than a press still opens the task.

## 1.10.1

**Agents tick boxes where you would.** Many sites hide a checkbox itself and show its label instead (Gmail's filter options do). An agent's click now lands on that label, so the box is ticked and the panel it is in stays open; before, the click fell outside the page and Gmail closed its panel. A button covered by something else (a cookie banner, a dialog) is no longer pressed through it: the agent is told what is in the way. And when an agent sets a checkbox or picks from a site's own dropdown (a birthday's Month, say), tavya checks the page took it instead of reporting it done.

## 1.10.0

**The app's browser stays behind your windows.** New agent pages open in a tab behind the one you are looking at, and the window no longer jumps in front of your own windows when an agent opens a page. Checkouts whose card fields check themselves when you leave them (as many payment forms do) are ready when the agent presses Pay, even while you work in another window.

**A click says what happened.** After an agent clicks, tavya tells it what followed within two seconds: a new page, a new tab, a download, a request, or a change on the page. When nothing followed, or something covered the button, the click shows as "no effect" in the browser log and the agent is told not to press a Pay or Order button again blindly.

## 1.9.0

**Use a task's tab from anywhere.** Show tab (and every tab link an agent sends you) now opens the page live in tavya, and you can use it there: click, scroll, type, paste, enter a code. It works the same from your phone. On this computer the app's browser window also comes to the front where your desktop allows it (Windows, the Mac, X11, Sway, Hyprland, KDE); on GNOME under Wayland, which lets no app raise its own window, tavya names the window to switch to: *tavya — your name*.

## 1.8.1

**No more warning bar in tavya’s browser.** Its window no longer opens with Chrome’s grey “You are using an unsupported command-line flag” bar. Sites still see the ordinary Chrome it is, so Google’s sign-in still works there, and the window still has its “tavya — <account>” title.

**Agents' clicks work in every tab of the app's browser.** A click in a tab you were not looking at (one behind another tab, or in a minimised window) used to take five seconds and sometimes do nothing: a checkout's Finalize Order, for one. The app now keeps the pages agents work in drawn, without switching your tab or bringing the window forward.

## 1.8.0

**Let agents use this screen on Windows (early access).** Tick **Let agents use this screen** in the tavya menu and your agents can see and use the apps on this PC, as on Linux and the Mac: the amber frame and pill show when one is at work, your own mouse or keys make it wait, and **Esc** stops it. Browsers, tavya’s own windows, the administrator and sign-in prompts and password fields stay off limits, and so does any window running as administrator; Outlook, Teams, WhatsApp, password managers, banking apps and the Terminal (with the Run box, Start’s search, Task Manager and File Explorer’s address bar, which run commands as you) ask you once first. The main display only, for now.

**Show tab works from your phone.** When you open a task's tab from another device, the app's browser now restores its window if it was minimised and keeps painting it when other windows cover it, so you see the page instead of waiting. When it still can't send a picture, for example because the screen is locked, it says so within five seconds.

## 1.7.0

**Let agents use this screen on the Mac (early access).** On macOS 14 or later, tick **Let agents use this screen** in the tavya menu and allow tavya in System Settings → Privacy & Security under **Screen Recording** and **Accessibility** (macOS asks once). Your agents then see and use your Mac’s apps as on Linux: the amber frame and pill show when one is at work, your own mouse or keys make it wait, and **Esc** stops it. Browsers, tavya’s own windows, password and Touch ID prompts and password fields stay off limits; Mail, Messages, password managers, banking apps and Terminal (with Spotlight, Script Editor and Shortcuts, which run commands as you) ask you once first. The main display only, for now.

**Agents can pay at checkouts whose expiry is a dropdown.** When an agent fills your card into a checkout in the app’s browser, a Month, Year or Country dropdown now gets the right choice (Tello’s, for one, used to stop the payment at the month). The card is still typed without the agent seeing it.

## 1.6.0

**Agents act freely in tavya’s browser.** Nothing an agent does in the app’s browser asks you any more: no question before a purchase, a download or a click. What is signed in there is what you or the vault put there for agents.

## 1.5.0

**Agents can upload large files in tavya’s browser.** A Store package, a video or a disk image of up to 5 GB now reaches a page’s file field, “Select file” button or drop zone (it used to stop at 10 MB). The app downloads the file in the background into a private folder of its own, checks every piece, picks up where it stopped after a dropped connection or sleep, and keeps 2 GB of your disk free; the page reads it from your disk, as if you had chosen it. Each file is deleted once the tab that got it closes, after a day, or when the app quits. Agents may send at most 15 GB a day to your computer.

## 1.4.0

**Let agents use this screen (Linux, early access).** Tick **Let agents use this screen** in the tavya menu and your agents can see and use the apps on this computer, as you would: a click, typing, a key. A thin amber frame and a pill at the top show when one is at work and what it does; move your mouse or press a key and it waits for you; **Esc** (or **Stop** on the pill) stops it until you resume. Browsers are hidden from agents (they use your browser through tavya instead), tavya’s own windows, password prompts and password fields are never touched, and an app with your accounts in it (mail, messages, password managers, banking) asks you once before agents use it. Linux first: on X11, and on GNOME with Wayland (Ubuntu 24.04 and other GNOME 45+ desktops; sign out and in once after ticking it). Other Wayland desktops, the Mac and Windows follow.

**Agents can choose files for you in tavya’s browser.** A site’s “Select file” or “Browse” button (whose real file field is often hidden), a drop zone, or a page that asks through its own file picker now gets the file an agent gives it, without a file dialog on your screen.

**Pop-ups no longer stop agents.** An “Are you sure?” box, an alert or a “Leave site?” question used to freeze the page for agents; they now see it and answer it. Agents can also open menus that show on hover, drag cards and sliders, fill date and time pickers, and bring back a file a page downloads.

## 1.3.2

**tavya in Finder on Mac.** A project's view picker (Files) offers **Add to Finder**: its files appear in Finder under Locations and download only when you open them. Links to tavya.io open in the app.

## 1.3.1

**Payment and sign-in boxes inside pages, in tavya’s browser.** Agents can now see and use a box another site shows inside a page (such as Google’s payment form), and a window it opens (“Verify it’s you”) shows up for them instead of staying out of reach.

## 1.3.0

**Show tab.** When a task waits on you while its page is open in tavya’s browser, its question in tavya has a **Show tab** button that brings that window to the front with the page showing. A page an agent links in what it writes (“finish signing up in the Trello tab”) is the same button.

## 1.2.1

**Sign in to Google in tavya’s browser.** Google turned it away with “This browser or app may not be secure”, whoever typed. It now signs in like your everyday Chrome.

## 1.2.0

**tavya’s browser on your computer.** Tick **Open tavya’s browser** in the tavya menu (the tavya icon in the menu bar or system tray) and the app opens a Chrome window of its own for your agents, as `tavya relay` does. Sign in to sites there once, as you would in any browser; agents then use it for sites that turn cloud computers away, Chrome Web Store pages, and anything the tavya extension can’t reach.

- Your Autonomy settings decide every action it takes, exactly as in your own browser with the extension.
- It has a profile of its own, never your everyday Chrome’s, and no debugging port is open on your computer.
- Several accounts: one window each (the menu lists your accounts).
- It stays on: when your computer wakes or the app starts again, the window comes back and agents waiting on it carry on. Closing its window closes it until you tick it again (or the app restarts).
- If `tavya relay` already has it open for that account, the app says so and leaves it to the relay, and takes over if the relay stops (and the other way round).
- It needs Chrome (or Chromium or Edge), and on Linux a system keychain to keep your sign-in.

## 1.1.0

**Several tavya accounts in one app.** Stay signed in to your work and personal accounts at once.

- **Add an account**: click your name at the foot of the sidebar, then **Add account**. Your browser asks which account to sign in with; the one you were using stays signed in.
- **Switch**: the same menu lists your accounts, with a ✓ on the one you're looking at. Each keeps its own page, drafts and offline files just as you left them. The number beside an account is what's waiting for you there.
- **Notifications from every account**: each account notifies you, even when it isn't the one on screen. Clicking one opens it in the right account. The tray (menu bar on a Mac) counts what's waiting across all of them.
- **Links open in the account that can see them**; if more than one can, the app asks which.
- **Sign out of one**: **Profile → Sign out** signs out of that account only; the others stay signed in.
- An account signed out somewhere else says so, with **Sign in again** or **Remove**; the others keep working.

Your current sign-in carries over when the app updates: no need to sign in again.

Also new:

- **Windows**: tavya for Windows, with your projects' files in File Explorer.
- **Route agents' browsing through this computer** (in the tray, one switch per account): agents reach sites that turn cloud computers away through this computer's internet connection.
- **Close Window, Back and Forward** act on the window you used them in.
