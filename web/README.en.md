# RokBot web client

[简体中文](README.md)

Use the Bots on your own Host from a browser on a computer, phone or tablet, without installing a client. Computers and landscape tablets get the official desktop layout; phones get the official phone layout.

The interface is the same as the desktop client's, taken from the official Windows installer you download yourself (1.7.0 recommended, 1.3.0, 1.2.3 or 0.71.2 if it does not work). You build an "interface bundle" on a computer and upload it to your own Host, which serves it only to browsers signed in with a pairing code. The project does not distribute the bundle.

<p align="center"><img src="../docs/images/web-en.png" alt="Web client in a desktop browser and on an iPhone" width="860"></p>

## Usage

You need:

- a deployed RokBot Host whose admin page you can open;
- a computer (Windows, macOS or Linux) with Node.js 22.12+ and the complete web client package (with `web/`, `windows/` and `mac/`) or the complete repository.

### 1. Build the bundle

From the repository root:

```sh
node web/patchers/patch.mjs
```

The tool downloads and verifies the official `Grok_Bot_1.7.0_Setup.exe` (the same file the Windows client uses; set `ROKBOT_DESKTOP_DOWNLOAD_BASE` to override the download mirror), bundles `assets/logo/rokbot-icon-256.png` and `assets/logo/rokbot-icon-512.png` as the RokBot web icons, and writes `web/output/RokBotLocal-web-1.7.0.zip`.

If the 1.7.0 interface does not work for you, add `--version 1.3.0` (or `1.2.3`, `0.71.2`) to use that interface instead, or pass a downloaded installer with `--source`. The tool recognises the version by its hash.

| Option | Effect |
| --- | --- |
| `--source <file or directory>` | Use a downloaded official installer, `app-64.7z` or an installed original directory; 1.7.0, 1.3.0, 1.2.3 or 0.71.2 is recognised by hash |
| `--version <1.7.0\|1.3.0\|1.2.3\|0.71.2>` | Choose the interface version. Default 1.7.0 (recommended); fall back to 1.3.0, 1.2.3 or 0.71.2 only when needed |
| `--output <directory>` | Output directory, default `web/output/` |
| `--app-version <x.y.z>` | Version shown for the bundle (manifest and file name); not lower than the official renderer version; defaults to it |
| `--force` | Overwrite existing output |
| `--upload <Host address>` | Install the bundle on that Host after building and enable the web client; see the next step |
| `--password-file <file>` | File with the administrator password for `--upload` |
| `--verify-only` | Check the original, run the Windows recipe, and check the web entry and interface patches in a temporary directory, without writing files |

### 2. Upload it to the Host

Either:

- **Admin page**: open **Web client** on the Host admin page, click **Choose a file and upload** and pick the ZIP you just built. The web client is on by default, so it works as soon as the upload finishes; it stays off only if an administrator turned off **Enable the web client**.
- **Command line**: add `--upload` when building, for example `node web/patchers/patch.mjs --upload https://bot.example.org`. The administrator password is read from the `ROKBOT_ADMIN_PASSWORD` environment variable, the file given with `--password-file`, or the terminal; it never goes on the command line.

The Host checks the size and SHA-256 of every file against the bundle's own manifest. If anything does not match, nothing is installed and the previous bundle stays in place.

**Built into the image**: when you build the Host image on your own machine, the bundle can go straight into it, with no upload: `python3 host/release/build-docker.py --web-source windows/.cache/Grok_Bot_1.7.0_Setup.exe …` (or `--web-bundle <a built ZIP>`; `host/deploy.py up/update` accept both too). When no bundle has been uploaded, the Host installs the image's copy at startup and the admin page shows "built into the Host"; an image with a different bundle replaces it. An uploaded bundle always takes precedence, and deleting it falls back to the built-in one. Such an image contains the official interface: keep it to yourself and never push it to a public registry. The prebuilt images do not include a bundle.

### 3. Sign in

1. On the device you want to use, open `<Host address>/web/` in a browser, for example `https://bot.example.org/web/`. The **Web client** page of the admin page shows this address with a copy button.
2. Create a 6-character pairing code under **Devices & notifications** on the admin page and enter it. Each browser pairs separately; a code is valid for 5 minutes and works once.
3. In the browser where the admin page is open, click **Open in this browser** at the top right of the **Web client** page instead. No pairing code is needed.

The browser then remembers the device (the cookie lasts 400 days), so closing and reopening it does not sign you out. Signed-in browsers appear under **Devices & notifications** with the platform **Web client**, and each can be revoked on its own.

### Add to home screen

The web client can open from the home screen like an app, full screen and without an address bar:

- **iPhone / iPad**: open the web client in Safari, tap **Share**, then **Add to Home Screen**;
- **Android**: open the web client in Chrome, open the menu, then **Add to Home screen** or **Install app**;
- **Computers**: Chrome and Edge show an **Install** button at the right of the address bar.

## Features

- The full official desktop interface: conversations, Bot management, skills, marketplace, library, routines and settings, in Chinese and English, with dark mode following the system.
- **Responsive layout**:
  - computers and landscape tablets (792 pixels wide and up) get the official desktop layout, with the sidebar beside the conversation;
  - portrait tablets and narrower windows fold the sidebar away; it slides in from the left when needed;
  - phones (under 600 pixels wide) get the official phone layout, as in the [Android client](../android/README.en.md#key-capabilities): the home screen is the Bot list, a Bot opens a full-screen conversation, and menus and dialogs rise from the bottom;
  - the browser's back button and back gesture go back one step at a time: first closing an open panel, then returning from a conversation to the Bot list, and only then leaving the page;
  - when a phone keyboard opens, the message field moves up with it instead of being covered; the iPhone notch and home indicator areas are kept clear.
- **The Bot's computer**: conversation details show the live screen of the Bot's computer. In the large view you can operate it directly with mouse, keyboard or touch.
- Attachments: upload files from the device (large files in chunks), download files the Bot sends, view images full screen.
- **Chat list arrangement**: the bell button left of Search at the top of the chat list (on phone widths, a copper bell button at the top right, left of New Bot), or Settings → General → Chat list → "Sort by last message", orders Bots and groups by their last message, newest first, in the same four foldable groups as the Android app: Needs attention (an open question, form, approval card or handoff), In progress (a running or composing Bot), Unread and Read. Click again or turn the switch off for the default order. The button is highlighted while on and follows the Settings switch. The choice is kept in this browser; the desktop apps work the same way.
- **In-app model configuration**: inspect, edit, probe, and test Host model routing directly from web Settings or the onboarding banner (supporting administrator password step-up authorization).
- Notifications: while the page is open, new messages from Bots you are not looking at show as browser notifications; clicking one opens that Bot. The Bot on screen does not notify again.
- The link `<Host address>/web/?agent=<Bot ID>` opens a Bot's conversation directly.

## Notes and limitations

- **Only the Bot's computer on the Host.** The web client cannot let a Bot operate the device you are using or run commands on it; use the Windows or Mac client for that. "Teach the Bot a task" (recording a demonstration) is not available.
- **No Tailcat.** For access from outside, use a VPN, a tunnel or an HTTPS domain. The web client connects only to the Host that serves the page; to use another Host, open that Host's web client.
- **Plain http works, but a few features need https.** Browsers allow the microphone, dictation and notifications only on https (or local `localhost`), so these are unavailable on an http address, and the Bot's computer screen shows a one-line "not encrypted" note (operation is unaffected). Always set up https for use over the internet.
- **No notifications once the page is closed.** For background notifications, use the Android or iOS client, or set up Bark push on the admin page.
- Browsers: recent versions of Chrome, Edge, Firefox and Safari. On iPhone and iPad every browser uses Safari's engine and behaves like Safari.
- Settings and interface state are stored in the browser. In another browser, or after clearing site data, settings return to their defaults (conversations and Bots live on the Host and are unaffected). Clearing site data also clears the sign-in, so pair again.

### Testing

Before every release, Playwright runs the full flow at 8 emulated device sizes (Chromium and Firefox on Windows, WebKit on Mac, Android phone and tablet, iPhone 15, iPhone SE, iPad Pro in landscape) with both the 1.2.3 and 0.71.2 interfaces. Uploading, LAN http sign-in, real model chats and the live view of the Bot's computer were also verified on a real server. It has not been tested in browsers on real devices; please [open an issue](https://github.com/hongfaqiu/rokbot/issues) if something goes wrong on yours.

## Security

- The bundle is stored only on your Host. Visitors who have not signed in see only the sign-in page and cannot fetch any file of the bundle.
- The sign-in credential is an HttpOnly, SameSite=Strict cookie that page scripts cannot read; on https it is also Secure. Only requests that carry the cookie and come from the same address can call the Host.
- Each browser is a separate device that you can revoke under **Devices & notifications**. Web client devices have no desktop execution permission.
- Sign-in is rate limited, and a pairing code expires after 5 minutes and works once.

## Updating and removing

- **Update the interface**: build and upload a new bundle. It replaces the old one as a whole; signed-in browsers keep their pairing and only need a reload. After upgrading RokBot, build the bundle again with the tools from the same release.
- **Pause**: turn off **Enable the web client** on the **Web client** page. The bundle stays, and signed-in browsers cannot open the web client until you turn it back on.
- **Delete**: click **Delete the bundle** to delete an uploaded bundle. The web client then uses the image's built-in bundle if there is one, and stops otherwise. The built-in bundle cannot be deleted; turn off **Enable the web client** instead. Signed-in browsers stay listed under **Devices & notifications**, where you can revoke them.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `/web/` says the web client is not enabled yet | Upload a bundle on the **Web client** page of the admin page and turn on **Enable the web client** |
| Upload says the bundle format is unsupported | The bundle was built with tools from a different release than the Host. Build it again with the package matching the Host |
| Building reports a hash mismatch | Only unmodified official Windows x64 1.7.0, 1.3.0, 1.2.3 or 0.71.2 installers are supported. Leave out `--source` to let the tool download one |
| The pairing code is rejected | Codes expire after 5 minutes and work once. Create a new one under **Devices & notifications** |
| The page suddenly returns to sign-in | This browser was revoked under **Devices & notifications**, or its site data was cleared. Pair again |
| Microphone, dictation or notifications do not work | The address is http. Open the web client over https |
| The Host's domain or port changed | The sign-in only applies to the old address. Pair again on the new one |

## Maintenance

- `client/` holds the browser-side code and self-contained bridge scripts (`native.js`, `web-shell.js`, `boot-data.js`, `web.css`, `bridge.js`, `gateway.js`, `services.js`, etc.); `patchers/` builds and uploads bundles; the Host side is `host/server/web-client.mjs`.
- How it works is in the [technical documentation](../docs/ARCHITECTURE.en.md#web-client); test commands and the environment variables they need are under [tests and maintenance](../docs/ARCHITECTURE.en.md#testing).

## License and support

Non-commercial use only; see [LICENSE](../LICENSE). Repository: <https://github.com/hongfaqiu/rokbot>. Most of this project's code was written with AI assistance. A generated bundle contains the official program's interface: install it only on your own Host and do not share it publicly.
