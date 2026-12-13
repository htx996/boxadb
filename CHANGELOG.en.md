# Changelog

English mirror of `CHANGELOG.md`, kept date-by-date. If a date or bullet is missing here,
the UI falls back to the Chinese text — so add both when you add a release note.

## 2026-12-13

- New **interface themes**: the 🌐 menu now has a Theme section with seven looks — Default (dark), Light, Paper & Ink, Porcelain Blue, Pine Smoke, Sky Cyan, Honey Apricot — plus Follow system, which switches along with your OS light mode. Your pick is remembered in this browser and applies instantly.

## 2026-12-12

- New **Text input** page: send Chinese text or long strings straight into the field the TV is focused on, instead of pecking with a remote. A ~18 KB open-source input method is bundled — tap Enable and it installs and switches over for you. Includes Send, Paste and send, Clear, Backspace, Select all, plus Search / Done / Enter, and one tap restores your previous input method.
- New **My devices**: any device you connect is saved automatically, so next time one tap switches to it instead of hunting for the IP. Cards show the brand logo, model and Android version; you can pin, rename, delete, or add a new IP right inside the sheet.
- Where the list is stored is detected automatically: with a bridge that ships Node (desktop bridge since v0.1.5) it lives in that computer's data directory, so **switching browsers or opening a private window on the same machine no longer needs re-authorization**; otherwise it stays in the current browser. Sharing one list between phone and computer requires the NAS / Docker version.
- **Shared adb authorization**: once connected, the bridge's own adb key is preferred, so all browsers on one machine share a single key and the TV asks for "Allow USB debugging" only once. If the bridge cannot provide it, each browser keeps its own key and nothing else changes.
- The beginner guide's **Connect my device →** button now opens the My devices list directly, instead of making you find the IP field at the top.
- **Scan local network** was added to the My devices sheet: it finds devices on your subnet that already have debugging on and answer on 5555, and one tap connects. On the desktop bridge it works out of the box **after upgrading**; the currently released bridge build has no such endpoint, so an old bridge simply hides the button (nothing is broken).

## 2026-12-09

- The Install page gained a **Recommended apps** entry: when you have no installer handy, one click opens the download page with ready-made APK / XAPK / APKM packs. There is a button next to the title and a line inside the drop zone — both work.
- Fixed an interaction clash: clicking that link inside the drop zone no longer also opens the file picker — it just opens the resource page.

## 2026-12-08

- New **Guide** page: first-time visitors land here, so "you need to start the bridge app on the computer" is explained before you try, instead of after a failure.
- Device info now shows the **device date**: the clock on the box or TV itself (not your computer's), so a drifted clock is obvious at a glance.
- The Remote page gained **Fix NTP & reboot**: it points the time server and the connectivity probe at addresses reachable in mainland China, then reboots once to apply. The common stock-TV chain of "wrong clock → system thinks there is no network → various connection failures" is exactly this.
- When the bridge app is not running, the page no longer claims "pairing required"; it now says to open the bridge window and offers **Retry**.
- After a successful connection the page jumps to **Device info**; after disconnecting it always returns to the **Guide** page so you can follow the steps again.
- Wireless debugging wording was corrected: most boxes connect as soon as USB debugging is on, instead of making you guess which switch your Android version needs.

## 2026-11-29

- Fixed installers not being selectable on iPhone / iPad: APK files can now be picked, and wrong file types are rejected with an explanation.

## 2026-11-23

- Desktop builds now include **Windows ARM64** (useful on some mini PCs and ARM laptops).
- The **Auto-fill port** button is **always visible**: when no port is found it says why, instead of hiding the entry and leaving you looking for it.
- The web version can do **wireless debugging pairing** too (previously only the NAS-hosted version could).
- Fixed a Docker image build problem where some builds shipped missing runtime files, leaving the container unable to start.

## 2026-11-22

- Added quick links in the header and footer: video tutorial, Docker Hub page and the project page, so you no longer have to dig through the README.

## 2026-11-20

- New **wireless debugging pairing** UI: two steps, with automatic port lookup; after pairing the port is pinned, so later you only enter the IP and a reboot no longer means re-pairing.
- Waiting for the TV to turn on wireless debugging became a full-screen countdown that closes itself once connected.
- The Docker Compose example now uses the published image address, so `docker compose up -d` no longer fails to find an image.
