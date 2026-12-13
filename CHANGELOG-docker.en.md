# Changelog · Docker / NAS version

English mirror of `CHANGELOG-docker.md`, kept date-by-date. Missing dates or bullets fall back
to the Chinese text in the UI, so update both together.

## 2026-12-13

- The interface now speaks **three languages** — Simplified, Traditional and English — following your phone or computer's system language, with a manual switch in the 🌐 menu.
- New **interface themes**: seven looks (Default dark, Light, Paper & Ink, Porcelain Blue, Pine Smoke, Sky Cyan, Honey Apricot) plus Follow system, all in the 🌐 menu; your pick is remembered in this browser.
- **Slimmer header**: the Bilibili icon and the BoxADB subtitle are gone — language and themes now live behind one 🌐 button, and nothing wraps on narrow phone screens.
- The update bell shows release notes in all three languages too, falling back to Chinese when a line is missing.

## 2026-12-12

- New **Text input** page: send Chinese text or long strings straight into the field the TV is focused on — far faster than pecking with a remote. A ~18 KB open-source input method is bundled; tap Enable and it installs and switches over. Includes Send, Paste and send, Clear, Backspace, Select all and Search / Done / Enter, with one tap to restore your previous input method. Works from phones and tablets too.
- New **My devices**: anything you connect is saved, so one tap switches to it next time. Cards show the brand logo, model and Android version, and you can pin, rename, delete, or enter a new IP right in the sheet.
- **The device list now lives on the NAS** (`/data/devices.json` inside the container): a box you connected from your phone shows up on the computer and tablet too, at the same address. The sheet header says where the list is currently stored.
- **Shared adb authorization**: BoxADB hands its own adb key to every browser. This is what everyone asked for — **each device only needs "Allow USB debugging" tapped once on the TV**, after which phones, computers and tablets never see the prompt again. If the volume is not writable it falls back to one key per browser; nothing breaks, you just approve each browser once.
- Both of the above live in the `-v boxadb-data:/data` volume: **deleting that volume clears the list and forces every device to authorize again**, so keep it.
- **Scan local network** was added to My devices: it finds devices on your subnet that already have debugging on and answer on 5555, and one tap connects. It is **off by default** — add `BRIDGE_SCAN: "1"` to your compose file and recreate the container to get the button. The reason is that this form has no login, so leaving it on lets anyone who can open the page make the NAS sweep your LAN. Even when enabled it only scans the NAS's own subnet, only probes 5555, and never more than once every 15 seconds.

## 2026-12-09

- The Install page gained a **Recommended apps** entry: with no installer at hand, one click opens the download page with ready-made APK / XAPK / APKM packs. There is a button beside the title and a line inside the drop zone — both work.
- Fixed an interaction clash: clicking that link in the drop zone no longer also opens the file picker — it just opens the resource page.

## 2026-12-08

- New **Guide** page: while disconnected this is what you land on, and it explains how the NAS version connects to its first device — **nothing to install on a computer**, just enable debugging on the TV and enter the IP.
- Device info now shows the **device date**: the clock on the box or TV itself (not the NAS or your computer), so drift is obvious at a glance.
- The Remote page gained **Fix NTP & reboot**: it points the time server and connectivity probe at addresses reachable in mainland China, then needs one reboot to apply. The stock-TV chain "wrong clock → system thinks there is no network → various connection failures" is exactly this.
- Connection failures are now told apart:
  - **the service in the container is not running** → you are sent to the NAS app center or `docker ps` instead of being pushed into pairing;
  - **the service runs but the device port does not answer** → only then does the port / pairing guidance appear.
- The header gained a **changelog** bell, and this is the file the NAS version reads.
- After connecting you land on **Device info**; after disconnecting you always return to the **Guide** page.
- Wireless debugging wording corrected: most boxes connect as soon as "USB debugging" is on, instead of making you guess by Android version.

## 2026-11-29

- Fixed installers not being selectable on iPhone / iPad: APKs can now be picked, and other file types are rejected with an explanation.
  (This hit people opening the page from the fnOS app or a phone browser the most.)
