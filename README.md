# Virtuous Companion

Windows transport bridge between the Virtuous Companion WoW addon and the authenticated guild API. Tickets, raid views, and signup actions belong to the in-game addon; the desktop app only authenticates and synchronises data.

## Development

```powershell
# Node.js 22.12 or newer is required by the patched Electron toolchain.
npm install
npm test
npm start
```

## Windows release

```powershell
npm run dist:win
```

The output appears in `release/` as `Virtuous-Companion-Setup.exe`, a per-user Windows installer. It registers **Virtuous Companion** in Windows Settings → Apps → Installed apps (Tilføj eller fjern programmer). Uninstall removes the app, shortcuts and startup entry; preferences are preserved for a future reinstall. Releases are currently unsigned, so Windows SmartScreen can show an unknown-publisher warning until the guild adds a code-signing certificate.

The official download is [the latest Windows installer](https://github.com/Warriorcatzz/virtuous-desktop-app/releases/latest/download/Virtuous-Companion-Setup.exe). Existing portable versions need this installer once to gain automatic updates. Keep the package name and appId stable so existing encrypted Discord sessions and WoW paths survive.

Every push to `main` runs tests, builds on Windows, checks installation/uninstallation, and publishes a GitHub release. No manual version bump is needed for each push: `0.8.0` in package.json is a version train, and CI generates `0.8.<workflow run number>` before packaging. Bump the major/minor train for a new series. Published releases are immutable; failed draft releases can be resumed by rerunning the workflow. The installer, blockmap, SHA-512 update metadata and SHA-256 checksum are uploaded before the release becomes visible.

The installed app checks for stable GitHub releases on launch and every four hours, downloads updates in the background, and automatically applies a ready update while the window is hidden in the tray. It waits one minute and finishes any active sync before updating, then restarts quietly in the tray. While the window is open, **Restart and update** applies it immediately. Quitting also installs a ready update. No GitHub credentials are shipped to users. Development and portable runs do not auto-update.

## Background and Windows startup

The installed app enables **Start with Windows** once on first launch. It starts in the system tray without opening a window and waits one minute before starting network work. Subsequent launches respect startup being disabled in Windows Settings. Closing the window keeps sync running by default; double-click the tray icon to reopen, or choose **Quit Virtuous Companion** to exit. Both defaults can be changed under **Background & startup**. Automatic updates preserve these preferences and uninstall removes the startup registration. Release CI verifies installation, quiet startup, uninstall while running, and a real installed upgrade from the previous public release while preserving setup.

Choose the main `World of Warcraft` folder, then connect Discord in the system browser. The server verifies Virtuous membership and current roles. The resulting revocable companion session is encrypted with Electron `safeStorage` (Windows DPAPI); Discord access tokens are never stored in the app.

## Sync lifecycle

1. The addon queues actions in `VirtuousAddonDB.outbox`.
2. WoW writes `WTF/Account/<account>/SavedVariables/VirtuousCompanion.lua` on logout or `/reload`.
3. The companion parses data-only Lua without evaluating it, and posts the outbox to `POST /api/public/companion/sync`.
4. The API returns acknowledgements plus authorised ticket, character, raid, and signup snapshots.
5. The companion atomically generates `Interface/AddOns/VirtuousCompanion_Data/Data.lua`, following the same data-addon pattern used by TSM Desktop.
6. `VirtuousCompanion` declares that generated addon as an optional dependency, so WoW loads the inbox before the main addon consumes it on the next `/reload`.

Version 0.7.2 fetches the full guild Discord-name directory directly from the guild data service, using the existing Companion session and installation ID. It checks current guild membership and exports only registered character names and Discord server display names. If the website sync already includes `discordRoster`, that snapshot is used directly. Older deployments without the directory endpoint can still show your own registered characters. Addon 0.8.1 supports full roleplay names and both displayed and internal realm names. Unknown names remain blank.

WoW does not expose arbitrary live file I/O to addons. One `/reload` exports queued actions; after the desktop syncs, another `/reload` imports the response. WoW may remain open throughout. The companion checks changed SavedVariables every two minutes, and the manual Synchronise button remains an override.

See [PROTOCOL.md](PROTOCOL.md) for the server contract. Production deployment requires the companion session migration and website routes included in `virtuous-guild-page`.
