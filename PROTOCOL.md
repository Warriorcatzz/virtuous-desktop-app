# Companion authentication and addon sync protocol v1

## Discord login

1. The companion posts its random installation UUID to `POST /api/public/companion/auth/start`.
2. It opens only the returned official `https://discord.com/oauth2/authorize` URL in the system browser.
3. The website exchanges the OAuth code, checks Virtuous membership and membership screening, and discards the Discord access token.
4. The companion polls `POST /api/public/companion/auth/poll` with a separate high-entropy polling secret.
5. A successful poll returns a revocable 30-day companion session. Only its SHA-256 hash is stored server-side; the local token is encrypted with Windows DPAPI.
6. `POST /api/public/companion/auth/logout` revokes the session.

The companion calls `POST /api/public/companion/sync` with `Authorization: Bearer <companion session>`. Every sync refreshes membership and role IDs from the bot-published Discord directory. A missing member revokes the session.

```json
{
  "protocol": 1,
  "installationId": "uuid",
  "cursor": null,
  "character": { "guid": "Player-...", "name": "Name", "realm": "Realm" },
  "events": [{ "id": "stable-id", "type": "raid.signup", "createdAt": 1794163200, "payload": {} }]
}
```

The response is:

```json
{
  "protocol": 1,
  "cursor": "opaque-server-cursor",
  "acknowledgedEventIds": ["stable-id"],
  "tickets": [],
  "characters": [],
  "discordRoster": [{ "wowName": "Character", "discordName": "Discord server display name" }],
  "raids": [],
  "notices": []
}
```

## Local transport

Outgoing actions use WoW's normal account SavedVariables file. WoW flushes that file on `/reload`, logout, or exit. The desktop never edits it.

Incoming snapshots are written atomically to the generated `VirtuousCompanion_Data/Data.lua` addon as `VirtuousDesktopInbox`. `VirtuousCompanion` loads after that addon and consumes the inbox on login or `/reload`. This permits TSM-style synchronisation while WoW remains open, but WoW's addon sandbox still requires a UI reload before newly written Lua can be read.

Rules:

- Authenticate the person and authorise every event and exported record server-side.
- `discordRoster` contains registered character names and current Discord server display names, with optional `ownerCharacter` holding a public canonical character name shared by characters of the same database owner. It is available to authenticated guild members, excludes ambiguous character aliases, and replaces the local snapshot on every successful sync. Ownership comes from database account records, never matching display names. It carries no account or Discord IDs, usernames, roles or private ticket data.
- Full roleplay names and canonical first names are both exported as `wowName` aliases; ambiguous aliases are omitted individually. An older API without this field remains usable for the caller's own characters through its authenticated `characters` and `profile.name` response. An explicitly empty `discordRoster` is authoritative and clears the directory.
- Production sync always reads `GET https://data.virtuous.dk/api/v1/guilds/991209303082012702/companion-roster?env=live` with the same Bearer session and `x-virtuous-installation-id`, including when the website supplies an inline `discordRoster`. The data API checks the session hash, installation, environment, guild, expiry, revocation and current membership before returning `{ protocol: 1, guild_id, env, discordRoster }`. A validated empty database roster clears old associations. An unavailable endpoint (404) permits the legacy website or own-character compatibility fallback; other failures preserve the previous generated data file for retry. Custom API origins never send their sessions to the production data service.
- Treat `(user, installationId, event.id)` as an idempotency key.
- Only acknowledge events committed to the database; retries must return the same outcome.
- Ticket mutations carry expected revisions once editing/closing is added.
- Export private ticket conversation text only in the authenticated requester's member-scoped snapshot. Keep it out of guild-wide operational snapshots.
- Reject unknown event types and oversized strings/arrays.
- `ticket.material.create` carries a linked character ID, materials, purpose, optional BiS reference, and notes.
- `ticket.absence.create` carries first/last ISO dates and a reason.
- `ticket.reply` carries the requester's ticket kind, ticket ID, and a reply of at most 1,000 characters. The API rechecks ticket ownership and open state before queuing it.
- `raid.signup` carries an event ID plus `signup` or `withdraw`; the API derives Main/Alt status and revalidates team access server-side.
- Future loot/mail events get their own versioned payloads; do not overload `ticket.create`.
