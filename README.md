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

Download the Windows installer from the [Virtuous website](https://virtuous.dk/companion) after signing in. Installers are kept in private storage; GitHub Releases and public Actions artifacts do not provide downloads. Existing portable versions and versions using the old public GitHub update feed need one website installation to switch to authenticated updates. Keep the package name and appId stable so existing encrypted Discord sessions and WoW paths survive.

Every push to `main` runs tests, builds on Windows, checks installation/uninstallation, and publishes the installer directly to private website storage from the same job. No manual version bump is needed for each push: `0.9.0` in package.json is a version train, and CI generates `0.9.<workflow run number>` before packaging. The website verifies the GitHub workflow's short-lived OIDC identity, pins the repository and main-branch release workflow, and verifies all chunk hashes plus the complete installer SHA-512 before publishing an immutable release. This requires `id-token: write`; no long-lived publishing secret is needed. Deploy the website release endpoints before running the first private release workflow.

After Discord pairing, the installed app checks the authenticated Virtuous update feed on launch and every four hours. Each metadata and installer request uses the app's existing revocable session and installation ID; an unpaired or expired session makes no update request. Updates download in the background and apply while the window is hidden in the tray. The app waits one minute and finishes any active sync before updating, then restarts quietly in the tray. While the window is open, **Restart and update** applies it immediately. Quitting also installs a ready update. No GitHub or storage credentials are shipped to users. Development and portable runs do not auto-update.

## Background and Windows startup

The installed app enables **Start with Windows** once on first launch. It starts in the system tray without opening a window and waits one minute before starting network work. Subsequent launches respect startup being disabled in Windows Settings. Closing the window keeps sync running by default; double-click the tray icon to reopen, or choose **Quit Virtuous Companion** to exit. Both defaults can be changed under **Background & startup**. Automatic updates preserve these preferences and uninstall removes the startup registration. Release CI verifies installation, quiet startup, uninstall while running, and a real installed upgrade from the previous private release while preserving setup. The first private release skips the upgrade comparison because no previous private installer exists.

Choose the main `World of Warcraft` folder, then connect Discord in the system browser. The server verifies Virtuous membership and current roles. The resulting revocable companion session is encrypted with Electron `safeStorage` (Windows DPAPI); Discord access tokens are never stored in the app.

## Sync lifecycle

1. The addon queues actions in `VirtuousAddonDB.outbox`.
2. WoW writes `WTF/Account/<account>/SavedVariables/VirtuousCompanion.lua` on logout or `/reload`.
3. The companion parses data-only Lua without evaluating it, and posts the outbox to `POST /api/public/companion/sync`.
4. The API returns acknowledgements plus authorised ticket, character, raid, and signup snapshots.
5. The companion atomically generates `Interface/AddOns/VirtuousCompanion_Data/Data.lua`, following the same data-addon pattern used by TSM Desktop.
6. `VirtuousCompanion` declares that generated addon as an optional dependency, so WoW loads the inbox before the main addon consumes it on the next `/reload`.

The Companion fetches the full guild character directory directly from the database-backed guild data service, using the existing Companion session and installation ID. This is authoritative even when the website sync includes an older inline directory. The API checks current guild membership and exports registered character names, Discord server display names, and an optional public `ownerCharacter` anchor identifying characters registered to the same owner. No account IDs are exported and matching display names never imply ownership. This allows the addon to show a crafter's online registered alt without requiring a website publish. Only a missing directory endpoint permits the legacy website or own-character fallback; other failures retain the previous generated data.

Profession scans saved by the addon also sync through the authenticated guild data service. The helper resolves scans against the caller's registered characters, and the API independently checks ownership. Native scans provide complete coverage; catalogue checks carry their exact coverage version so they preserve recipes outside that catalogue. Uploads and directory pages are bounded, incomplete syncs retry on the existing automatic schedule, and errors retain the latest downloaded recipe directory and catalogue metadata while normal action acknowledgements continue. This release preserves the profession sync used by the local 0.9.0 previews; the 0.9 version train allows those installations to upgrade without losing that support.

WoW does not expose arbitrary live file I/O to addons. One `/reload` exports queued actions; after the desktop syncs, another `/reload` imports the response. WoW may remain open throughout. The companion checks changed SavedVariables every two minutes, and the manual Synchronise button remains an override.

See [PROTOCOL.md](PROTOCOL.md) for the server contract. Production deployment requires the companion session migration and website routes included in `virtuous-guild-page`.

