# Dungeon Blitz Discord Bot

## Play now

**[Play in browser](https://dungeonblitzr.theminesa.studio/web)** · **[Add the bot to your server](https://dungeon-blitz-discord-bot.neoibrahim-gunes.workers.dev/install)** · **[Join the Discord community](https://discord.gg/minesa)**

1. Join the community and run `/account create`.
2. Select **Verify with Discord** and authorize with your verified Discord email.
3. Return to Discord to **Set password**, then sign in with your Discord email — or use **Discord login** in-game without setting a password.

Developer documentation follows.

This Discord bot designed for the Dungeon Blitz: R—The Minesa Studios Discord server. It handles integrations with GitHub and game stuffs.

## Cloudflare deployment

The production host is a Cloudflare Worker (`src/worker.ts`) backed by `mini-interactions` and Workers Static Assets (`public/`). `wrangler.jsonc` carries the cron triggers previously defined in `vercel.json`: the daily game health check, the 03:00 UTC server restart, and the half-hourly sponsor refresh.

```bash
npm install
npm run deploy:dry-run   # bundle check only
npm run deploy           # registers Discord commands, then deploys the Worker
npm run dev              # local Worker on Wrangler
```

Set the existing Discord/MongoDB/game secrets as Worker secrets. `PUBLIC_BASE_URL` must be the public Worker or custom-domain origin because Discord needs absolute OAuth redirect and pack-image URLs; add the matching `/api/discord-oauth-callback` URL in the Discord Developer Portal before cutting over. `npm run register` can be run by itself when only command registration changed.

## Commands

The bot is public: a short player set (`/account`, `/player`, `/daily`, `/lobby`) is registered **globally**, so every guild the bot is added to offers it, while the shop, `/authorize`, `/feedback` and the staff commands stay on the community server (`DISCORD_GUILD_ID`) — an administrator of a foreign guild must not get `/admin ban`, `/server` or `/env` on our game. `npm run build` (run on every production deploy) overwrites both sets — see [Command registration](#command-registration).

Every reply is a Components V2 **container**; follow-up actions are buttons, select menus and modals on that message rather than extra commands. Game icons (classes, disciplines, currencies) are application emojis — see [Emojis](#emojis).

- `/account create` sends an owner-bound Discord OAuth link. A MongoDB-backed game account and complete empty save document are created only after Discord returns a verified email; the player then sets the initial password with the **Set password** button.
- `/account view` is the player's private panel: their current character (name, then a `-#` line with level, class and discipline), every character with a **View** button, and buttons to set or reset the game password and turn upgrade DMs on or off. **View** opens the character's balances, current quest and playtime, with **Rename** (500 Mammoth Idols) and **Delete**. Each of those asks "are you sure?" in a separate ephemeral message, and every action re-reads the account when it runs, so a stale panel cannot act on a character that was already renamed, deleted or moved. Rename and delete are carried out by the game server — see [Character rename and delete](#character-rename-and-delete).
- `/player name` shows anyone a character's public card: portrait, level, gold and current quest, and nothing else. Autocomplete lists live characters with their owner's Discord username.
- `/daily` (every guild) adds Royal Sigils to the player's account credit once every 24 hours: 1 on the first day of a streak, 2 on the second, one more for each day after that. The clock is real time from the player's last claim; a claim more than 48 hours after it starts the streak over at 1. Kept in the `dailyClaims` collection (`{ _id: discordId, lastClaimAtMs, streak, totalSigils }`); that total is one of the Royal Sigil sources `/packs` spends, and the reply shows the player's current spendable balance. Royal Sigils are account credit and are not Silver Sigils, the character-level currency earned and spent in game. Needs a linked game account (`/account create`).
- `/lobby guild [channel]` (administrator, every guild) links the in-game guild the caller *leads* to a Discord channel: guild chat appears in the channel under each character's name, and the channel's messages reach guild chat tagged `[Discord]`. Nobody needs the launcher. The caller's linked account must have a character at guild rank 0 (Guild Master); officers and members cannot link. `none` unlinks, and running it with no channel shows the link in use. See [Linked guild chat](#linked-guild-chat).
- `/lobby world [channel]` (administrator, every guild) moves the game's world (lobby) chat to a Discord channel: the game server links its Discord lobby to that channel (Discord "Linked Channels"), so players speak there as themselves through the game. Give a channel as `#channel-name`, `<#id>` or a raw id; `none` returns to the server's default channel, and running it with no channel shows the channel in use now. The reply only says the channel moved once the game server confirms the link. The game holds one lobby link at a time, so the last guild to move it wins. See [Linked lobby chat](#linked-lobby-chat).
- `/authorize [connection]` sends owner-bound Discord OAuth links that connect a player's Discord account to the game's Discord surfaces: the Game Stats widget on their profile, the Social SDK's friends and rich presence, and its lobbies and chat. `connection` picks one; without it the reply offers a link for each, plus an "everything" link that authorizes them together. Links expire after 10 minutes and only the player who invoked the command can complete them.
- `/packs` opens the pack shop with the player's current spendable Royal Sigil balance at the top: Sponsor (free, once, Sponsor role), Booster (free, once, for members who have boosted the community server for 7 days — the member's `premium_since` is always read on `DISCORD_GUILD_ID`, whatever guild `/packs` was run in), and the paid Supporter, Adventurer, Hero and Champions' packs. Each pack shows its banner from `public/assets/packs/<id>.png`, served from the production deployment, and what it hands out matches that banner, trove keys (`DragonKeys`) included; a pack promising several mounts or dyes never rolls the same one twice. The Booster claim is recorded in the `packClaims` collection rather than on the profile, so a booster needs no linked GitHub account. It writes each pack's rewards straight into the chosen character's save: credit is deducted (or the one-time Sponsor Pack claim recorded) before the rewards roll, and a purchase whose rewards cannot be written is refunded automatically. Every write is addressed by the `_id` of the save document the shop read the character from, and each reward is **confirmed by reading the character back out of the save** — a write MongoDB accepted but the save does not show is reported as failed (and refunded) instead of confirmed, so the shop can never charge for rewards nobody can find.
- `/feedback` opens a modal for either a bug report or a feature request and files it as a GitHub issue in the private tracker, recording the reporter as their Discord username and user ID and optionally linking screenshots they upload. Any member can use it in the server, one feedback item per 10 minutes; the confirmation is ephemeral and quotes the issue number rather than a link, because the tracker is private.
- `/admin profile player` (administrator) shows a player's Discord and GitHub identity, sponsor state, shop credit and every live character's balances.
- `/admin ban target duration [reason]` (administrator) bans a Discord member from the game for a limited time. `duration` is one of `1-hour`, `1-day`, `3-days`, `7-days`, `30-days` or `Permanent`; the bot resolves the member to their linked game user and asks the game server to enforce it, which also drops a live session.
- `/admin unban target [reason]` (administrator) lifts a game ban, permanent or otherwise.
- `/admin maintenance seconds` (administrator) starts the in-game maintenance warning.
- `/admin credits player dollars [note] [mode]` (administrator) adds Royal Sigils to a linked player at 100 Royal Sigils per $1. It stacks on top of what the player paid on GitHub Sponsors and Patreon, is audited on the player's profile, and can be spent in `/packs`. `mode: remove` takes added credits back (for a grant entered by mistake): it only touches added credits, never what a GitHub sponsorship is worth, and refuses an amount larger than the player's added credits. Each removal is audited as a negative entry next to the grants. Credits already spent on packs stay spent, so the player's balance shows 0 until new credit covers the gap.
- Royal Sigils (`/packs`) are account-level pack credit: every $1 a player has paid is 100 Royal Sigils, plus admin-granted credit and `/daily` earnings, minus pack purchases. GitHub Sponsors payments, monthly and one-time, are rebuilt from the sponsored account's sponsor activity (start, tier change, cancellation, refund; needs `GITHUB_TOKEN` of an owner of the sponsored account); an immediate upgrade also credits the modeled prorated tier difference, while a downgrade never removes already-paid credit. Patreon charges are read when `PATREON_ACCESS_TOKEN` (creator access token) and `PATREON_CAMPAIGN_ID` are set, matched to the player by the Discord account linked on Patreon. GitHub/Patreon source data is refreshed into a shared snapshot at most every 30 minutes (and by the `/api/sponsor-sync` cron), with the last good snapshot used during an outage; the donation history is stored on the profile, and the shop's **My Royal Sigils** button lists it month by month, including cancellations and resubscriptions. `/admin sponsor` shows the same list for a GitHub login. Royal Sigils are distinct from Silver Sigils, the in-game character currency spent in the Silver Sigil Store.
- `/admin idols player operation amount` (administrator) atomically adds or subtracts Mammoth Idols. Player autocomplete lists live characters with their owner's Discord username and current Idols.
- `/admin rewards player [character] [reset-credit]` (administrator) removes the mounts and legendary dyes the shop can grant from a player's save. That is every idol-buyable mount and every legendary dye, including ones the player bought themselves, so use it only to undo test purchases, and with `reset-credit` also clears their pack purchase history so a pack can be bought again. Rewards are written to the stored save, so run it while the target character is out of game — the game server owns the save of a character that is online.
- `/admin grant` (administrator) opens an interactive panel for handing out one specific thing: pick the player, the character, the item type (gold, Mammoth Idols, Dragon Keys, Dragon Ore, Silver Sigils, Royal Sigils, mount, legendary dye, trove chest, potion, all class gear, materials or experience), the exact item where one is needed, then **Add** or **Remove**. Balances, experience and counted items ask for an amount in a modal; mounts and dyes are one-of-a-kind, so their add/remove applies on the click. Royal Sigils are the exception: they are account-level `/packs` credit, so adding or removing them changes the player's audited bonus balance rather than a character save. Every other write is confirmed by reading the character back out of the save, and the result is posted to the operator log.
  - **All class gear** hands out every gear piece the character's class can use at **Legendary**, **Rare** or **Magic** in one click (394 pieces per class at each tier). A piece already held at a higher tier is never downgraded. **Remove** takes back the pieces held at exactly that tier, except ones the character is wearing.
  - **Materials** adds or removes an amount of *each* material of one rarity (Legendary, Rare, Magic, or all of them). A removal takes each material down to zero at most rather than refusing.
  - **Experience** adds or removes XP and the level follows it; the confirmation shows the level change (e.g. `Lv 2 → 9`). Removing more XP than the character has is refused.
  - The game server resolves which gear and material ids a tier or rarity covers, so these need a game server whose `/api/admin/rewards` knows the `gearSet`, `materialSet` and `xp` reward kinds; an older one answers `invalid-request` and nothing changes.
- `/admin widget [player]` (administrator) reports what is standing between a player and a working Game Stats profile widget: the application's game-stats access, the game server's scope switch, the connections the player authorized, the record Discord actually stores, and the payload the sync would send (built in dry-run mode, so it writes nothing).
- `/admin sponsor github_username` (administrator) inspects the visible GitHub sponsorship tier, status, and estimated total.
- `/admin sponsor-role [user] [github_username] [mode]` (administrator) marks a player as a sponsor by hand: it writes the player's linked-role metadata, which is how the **linked** Sponsor role is awarded, and marks their stored profile so sponsor packs and credit unlock. The player receives the role by authorizing their account (or claiming it from their own profile) — no role is granted by hand. `mode: remove` takes it all back. See [Sponsor role and the badge](#sponsor-role-and-the-badge).
- `/server` (administrator) shows the live game server and restarts it onto another branch: the running branch, commit, uptime and player count, every branch the VM can pull, and a restart onto the selected one (with a five-minute player warning, or immediately). A scheduled restart can be cancelled from the same panel.
- `/env view [key]`, `/env set key value`, `/env clear key` (administrator) read and change the live game server's `src/server/.env` without an ssh session, e.g. `/env set SERVER_LOGS off`. A change is written at once but applies at the next restart; the answer says whether one is owed and offers `/server`'s five-minute restart button for the deploy branch. `clear` leaves `KEY=` (empty), which a restart applies; a deleted line would keep its old value. The game server decides what may change: secrets (tokens, passwords, keys, Mongo URIs, credential URLs) are never sent to Discord and cannot be set from it, nor can the keys the restart's shell, git, pm2 or node act on (`NODE_*`, `GIT_*`, `PATH`, `DEPLOY_BRANCH`, …). Each change is appended to `src/server/data/env-changes.log` on the VM with the Discord id that made it. Needs a game server with `/api/admin/server/env`.

`/admin` is administrator-gated as a whole (a server can widen that in **Integrations**). `/admin ban` and `/admin unban` additionally check **Manage Server**, which an Administrator also holds.

### Public install link

[`/install`](https://dungeon-blitz-discord-bot.neoibrahim-gunes.workers.dev/install) (`api/install.ts`) sends a server owner to Discord's "add to server" page with the `bot` and `applications.commands` scopes and the permissions linked guild chat needs: View Channel, Read Message History and Manage Webhooks. Give out this link rather than a bare invite, which installs the bot without them. The application must be set to *Public Bot* in the Developer Portal.

### Command registration

`scripts/register.ts` (`npm run build`) does three bulk overwrites, in this order:

1. `PUT /applications/{app}/guilds/{DISCORD_GUILD_ID}/commands` with the community set — `/packs`, `/authorize`, `/feedback` — and the staff set — `/admin`, `/server`, `/env`, `/diagnose`, `/mailbox` — so they are offered on the community server only. Guild commands update instantly.
2. `PUT /applications/{app}/commands` with the public set — `/account`, `/player`, `/daily`, `/lobby` (`guild`, `world`) — plus the Activity's Entry Point command, which the global overwrite must carry. Global commands propagate to every guild the bot is in; Discord can take up to an hour to publish a change.
3. The linked role metadata (`is_sponsor`, `contributor`), which is application-wide.

It needs `DISCORD_BOT_TOKEN` and `DISCORD_APPLICATION_ID`; without `DISCORD_GUILD_ID` the community and staff sets are skipped rather than registered globally. Preview deployments skip registration unless `ALLOW_PREVIEW_COMMAND_REGISTRATION=true`.

Which set a command lands in is decided by `publicCommandModules` / `communityCommandModules` / `staffCommandModules` in `api/interactions.ts`. Put a command in the staff set when it acts on the game itself — a member's `default_member_permissions` Administrator bit is evaluated against *their own* guild's permissions, so it cannot be the only thing standing between a foreign guild admin and the game server.

Every player picker reads only live data: characters on a current `saves` document whose account is linked to a Discord user, shown as `Character · Lv 50 Mage — @username`. Old snapshot documents and the accounts imported from the old `Accounts.json` test data have no Discord link and never appear.

### Grant item names

Mount and dye ids are the game's own content ids: a save stores `mounts: [81]`, and only the game knows that `81` is called *Goldleaf Mare*. The bot ships a snapshot of every mount and dye name in `src/data/itemNames.ts`, generated from the game's `MountTypes.xml` and `DyeTypes.json`, so `/grant`, `/packs` and the operator log name what they hand out even when the game server cannot be asked. Regenerate it when the game adds or renames mounts or dyes:

```bash
npx tsx scripts/export-item-names.ts \
  ../private-dungeon-blitz-r/src/client/content/xml/MountTypes.xml \
  ../private-dungeon-blitz-r/src/server/data/DyeTypes.json
```

On top of the snapshot, the bot asks the game server for the live list, so a rename reaches the bot without a redeploy:

```
GET /api/admin/content          # same shared secret as the other admin routes
{ "ok": true,
  "mounts": [{ "id": 81, "name": "Goldleaf Mare" }],
  "dyes":   [{ "id": 4,  "name": "Onyx Shadesteel" }] }
```

A plain `{ "81": "Goldleaf Mare" }` map works too, and names may sit under `items.mounts` / `items.dyes`. The answer is cached for five minutes and shared by every picker, shop confirmation and operator log line.

The read is deliberately fail-open: a game server that has not added the route yet, or one that is unreachable, logs a warning and the bot keeps the snapshot names (and `Mount #<id>` / `Legendary dye #<id>` only for an id the snapshot does not know) rather than blocking a grant or a purchase. Nothing already loaded is cleared by a failed refresh.

To pin or override a name by hand — or to name an id the game server reports differently — edit the tables in `src/utils/gameItemNames.ts`. Manual entries are never overwritten by a later load.

### Ban enforcement

The game server enforces bans — only the process holding the player connections can refuse a login and drop a session. `/admin ban` and `/admin unban` call `POST /api/admin/ban` and `POST /api/admin/unban` with the same shared secret as the other admin endpoints, so the game server needs those routes; a deployment that can run `/admin maintenance` can ban too.

The `/admin maintenance` and `/admin idols` subcommands require matching `DISCORD_MAINTENANCE_API_SECRET` values in the bot and game-server environments. The bot defaults to `http://dungeonblitzr.theminesa.studio`; override it with `GAME_SERVER_BASE_URL` in the bot deployment when the game moves. (It used to default to the raw VM address `35.185.71.109`, which is a **reserved but idle** address in the same GCP project — the same finding `gameHealthCheck.ts` records against that IP. Nothing game-related listens there, so every admin call went to an address that cannot answer.)

If `/admin maintenance` or `/admin idols` replies with `503 "Discord admin API is not configured"`, the **game server** has no admin secret configured: add `ADMIN_API_SECRET` (or `DISCORD_MAINTENANCE_API_SECRET`) to the game server's `src/server/.env` with the same value as the bot's `DISCORD_MAINTENANCE_API_SECRET`, then restart it (`pm2 restart dungeon-mp`). Conversely, if the bot is missing `DISCORD_MAINTENANCE_API_SECRET`, the commands fail before any request is sent; set it in the bot deployment environment and redeploy.

### Linked lobby chat

Discord's Social SDK feature for this is **Linked Channels**: a lobby is linked to one Discord text
channel, and messages then flow both ways between the lobby and the channel. Players' messages
appear in the channel as themselves.

**Only the game server can make the link.** It holds the lobby and the saved sign-in of the lobby's
`CanLinkLobby` admin, and calls Discord (`PATCH /lobbies/{id}/channel-linking`) itself. The bot asks
for the move with the same shared secret as `/admin maintenance`, and never posts lobby chat into the
channel or creates webhooks there: the server owns the relay, and the linked lobby carries players'
messages.

| Route | What it takes / answers |
| --- | --- |
| `POST /api/admin/lobby-chat` | `{ guildId, channelId, channelName, requestedBy }`, where `channelId` is the channel's snowflake as a string, or `null` for the server's default channel |
| `GET /api/admin/lobby-chat` | `{ guildId, channelId, channelName, updatedAt, updatedBy }`: the channel in use now |

How the bot reads the POST's answer:

| Status | Meaning | Reply |
| --- | --- | --- |
| `200` | The server linked its lobby to the channel, then moved the relay | "Lobby linked to #channel", with the channel the server returned |
| `409` | Nothing moved: the server has no lobby, or no saved `CanLinkLobby` sign-in | The server's error, the channel lobby chat is still in, and the fix: run `node --env-file=.env tools/linkedDiscordLobby.js link --lobby <lobbyId>` on the game server once |
| `502` | Nothing moved: Discord refused the link or could not be reached | The server's error, the channel still in use, and what to check on the channel |
| other | Nothing moved (`400` bad body, `401`/`503` secret, `429` rate limit, `500`) | The server's error |
| no answer within 20 s | Unknown: the server may have linked the lobby after the bot stopped waiting | Run `/lobby world` with no channel to see which channel is in use |

`409` and `502` are not retried: they need a person to fix the server or the channel, and the server
rate-limits this route (10 changes per window). The interactions function is allowed 30 s
inside the Worker request lifecycle so the 20 s wait for the server fits inside it.

#### Can a channel be restricted to lobby players?

**No — not in game.** Discord states this directly: *"It's not possible for the game to know which
users should have access to that channel. Every lobby member can view and reply to all messages
sent in the linked channel."* Channel permissions are enforced **in the Discord client only**. A
player who cannot see the channel in Discord can still read and write it in game as long as they are
in the lobby, and the game has no way to narrow that further.

What *is* achievable is the two halves separately:

- **In game**, access is lobby membership and nothing else. The game's own lobby membership rules
  are the only gate. Discord's `CanLinkLobby` member flag (off by default, `1 << 0`) governs who may
  *change* the link, not who may read it.
- **In Discord**, a restricted channel does keep non-players out — but only of the Discord client.
  Anyone the channel is visible to in Discord reads every lobby message there.

So a "players only" channel is only half a lock. Do not link a staff or private channel on the
assumption that its permissions carry into the game. Discord's SDK exposes
`isViewableAndWriteableByAllMembers` on each channel precisely so a game can warn about this;
`/lobby world` reports the same thing from the channel's permission overwrites, and adds a
footer to the confirmation when the chosen channel carries role or member restrictions.

#### What the bot checks

Before the server is asked, the channel is confirmed with Discord: it has to exist, be a guild text
channel (`ChannelType.GuildText`; announcement, voice, forum and thread channels cannot be linked),
belong to the guild the command was run in, and not be age-restricted. A snowflake the bot cannot see
answers `404`, which the command reports as such, and a channel from another server is refused
outright.

Discord does not expose whether a channel is already linked to another lobby over REST, so the bot
cannot detect that. The server's link call is where it surfaces, as a `502`.

Discord's own requirements for the link (OAuth communication scopes, a persistent lobby, a lobby
member with `CanLinkLobby`, and the 20 linking operations per 2 hours rate limit) are the game
server's to meet; `tools/linkedDiscordLobby.js` on the game server sets the lobby up.

### Linked guild chat

`/lobby guild` links a guild's chat to a channel, and **the game server carries it both ways itself**, so it works for every member wherever they play: the browser, the Discord Activity or the launcher. `POST /api/admin/guild-chat` checks the channel and makes a webhook there; the link is live as soon as it answers (`status: "linked"`, `relay: true`) and is kept in `data/discord_guild_chat_links.json` on the game server. A member's guild line is posted through the webhook under their character's name, with their Discord avatar when their account is linked. While a member is online the server reads the channel every three seconds and prints what people write in the guild's chat as `[Discord] <name>`. Officer chat never leaves the game.

What it needs:

- **In the channel**, for the bot: View Channel, Read Message History and Manage Webhooks. [`/install`](#public-install-link) asks for all three; the command says which one is missing.
- **In the Discord Developer Portal**: *Bot → Message Content Intent* on. Without it Discord sends the bot empty messages and only game → Discord works; the command says so (`readsChannel: false`).

Links made before this used a Discord lobby that only the launcher could finish and speak through. They keep working as they did; the Guild Master runs `/lobby guild #channel` once more to move one over.

The channel is checked with Discord before the server is asked (a text channel in this server that the bot can see, not age-restricted), and the server checks it again. The link can only be made by the guild's leader: the bot resolves the caller's Discord id to their linked game account and reads `guild.rank` 0 off the save, and the game server checks that the Discord account named in `requestedBy` leads the guild before it links. `none` removes the link and its webhook.

### Sponsor role and the badge

The linked roles (`is_sponsor`, `contributor`) are normally written when a player runs the
verification page, which resolves their GitHub account and stores their OAuth tokens on their
profile. Someone added to the sponsor list by hand has no such visit, so `/admin sponsor-role`
writes the metadata for them.

**The Sponsor role is a linked role, so nothing is granted by hand.** Discord awards a linked role
from the user's role-connection metadata once they authorize: the role follows the metadata, and the
player can also claim it themselves from their own profile. `PUT
/guilds/{guild}/members/{user}/roles/{role}` grants a *plain* role and is not how a linked role is
awarded — against this one it answers `403 {"message":"Missing Access","code":50001}`, because the bot
does not hold Manage Roles for it. The command therefore makes **no role-endpoint call at all**; the
role-grant helper that used to live in `src/utils/discordRoleGrant.ts` is gone, leaving only a
read-only member lookup used to report what the player currently has. The command does the two
writes that actually decide the outcome:

1. the stored `isSponsor` flag, which is what `/packs` sponsor-only packs and the profile panel read;
2. the player's role-connection metadata, which is what Discord reads to award the linked role.

**The metadata cannot be written with the bot token.** Discord's
`PUT /users/@me/applications/{application.id}/role-connection`
[requires an OAuth access token with `role_connections.write` for that application](https://docs.discord.com/developers/resources/user),
and there is no bot-token equivalent. So the push reuses the access token the player granted at
verification, which is stored on their profile by the callback. An expired access token is renewed
through the refresh-token grant with `DISCORD_CLIENT_SECRET`, and the rotated pair is written back, so
no player interaction is needed at any point. **A player who has never authorized still cannot be
badged** — there is no stored token to act as them — and the reply says so instead of claiming a
badge moved; their stored sponsor flag is still written, so packs and credit work.

What the player does next is stated in the reply: if they already hold the role, nothing is needed;
if not, the role appears the moment they authorize their account, and they can claim it themselves
from their profile.

Two details keep the staff path from damaging what verification owns:

- The write **replaces** the whole connection, so the current one is read first and merged. The
  `contributor` badge belongs to the verification flow and is left as it stands; only `is_sponsor`
  is rewritten. A metadata key this deployment does not know about survives too.
- The stored `isSponsor` flag is **not** re-derived from GitHub. It was just set from the
  operator's decision, and re-checking GitHub would immediately undo a grant to someone who
  sponsors nothing there — the badge would then claim the opposite of the role next to it.

Both payload shapes come from one builder in `src/utils/database.ts`, so metadata written by hand
is byte-for-byte what a verification would write.

## Discord Activity

The game's Entry Point command launches the web client as a Discord Activity; it is a global command, so it is offered in every guild the bot is in. Discord loads it through its proxy at `<application id>.discordsays.com` and the page's game socket follows that host (`wss://<application id>.discordsays.com/game-ws`), so Discord itself has to know where to forward it — that is the developer portal's **Activities → URL Mappings**, not this repository:

| Prefix | Target |
| --- | --- |
| `/` | `dungeonblitzr.theminesa.studio` |
| `/game-ws` | `dungeonblitzr.theminesa.studio/game-ws` |

The `/` mapping is what lets the page and its files load at all; `/game-ws` is the game socket (and its dungeon-server siblings `/game-ws/1`, `/game-ws/2`, … — one prefix covers them all). Without a mapping that reaches the WebSocket route, the activity renders the game but stops on "Connecting to World…": the browser is told to open `wss://<application id>.discordsays.com/game-ws` and Discord has nothing to forward it to. When members report exactly that stall, this mapping is the first thing to check — it lives in the portal, so a deploy cannot fix it.

## Player feedback (`/feedback`)

Every member of the server can file a bug or feature request straight into the private issue tracker. The command checks a per-player cooldown first, opens a modal (a Bug/Feature radio, summary, details, optional steps or use case, optional screenshots), then POSTs to `POST /repos/{owner}/{repo}/issues`.

The radio choice becomes GitHub's **issue type metadata**: `Bug` or `Feature`. The body also starts with `Type: Bug` or `Type: Feature`, then records the reporter as **Discord username followed by the user ID in parentheses** (`Reported by hansklein (1234567890)`), then the two text fields. A bug's third field is rendered as **Steps to reproduce**; a feature's as **Use case**. The body does not record the server or a timestamp: every report lands in the one tracker, and GitHub stamps its own open time. **Both text fields are wrapped in fenced code blocks on purpose** — without the fence a player could inject an `@everyone` ping or a tracking link into a ticket that staff read. The tracker is private, but it is still a shared surface.

Reports are labelled `from-discord` so Discord filings are filterable. The title carries no `[Discord]` prefix: the label already records provenance, and a prefix only spends the title budget restating it. A missing label or disabled issue type makes GitHub reject the whole request with a `422`, so the bot retries without only the rejected metadata — the feedback is still filed and the type remains visible in the body.

### Screenshots and videos

The modal offers an optional upload of up to 3 files, **10 MB each**. Images render inline in the issue body; anything else (a video, a log, a save) becomes a bullet link with its size.

**The file is copied into the tracker repository, not linked on Discord.** A modal upload lives at a Discord `ephemeral-attachments/…?ex=…&is=…&hm=…` URL whose signature expires within about a day. GitHub's image proxy only caches images, and only once someone opens the issue; a video is a plain link nothing caches, so by the time staff clicked it Discord answered "This content is no longer available". GitHub's issues API has no attachment field either (the upload in GitHub's own editor is a web-only endpoint), so on submit the bot:

1. downloads each file from Discord, refusing anything over 10 MB (the stream is counted, not just `Content-Length`);
2. commits all of the report's files in **one commit** to a dedicated branch of the tracker repo — `bug-report-attachments` by default, created as an orphan the first time so it carries none of the code — under `reports/<date>/<discordId>-<ms>/<file>`;
3. links those files in the issue: `blob/…?raw=true` for images (renders inline), the `blob/…` page for everything else (view or download).

The files sit behind the private repository's permissions, so only people who can read the issue can open them. A file over the cap, or one that could not be archived (most likely a missing permission — see below), keeps its Discord link with a note in the issue that it expires; the report itself is always filed. A player whose file was too large is told so in the confirmation.

Each submitted attachment id is resolved against the interaction's resolved attachments before it is used, so an id the bot cannot vouch for — or one whose URL is missing or not HTTPS — is dropped rather than linked blindly. The destination is wrapped in `<>`, so a file named `a)b.png` cannot close the Markdown link early. Non-HTTPS URLs are dropped outright, so a crafted value cannot smuggle a `javascript:` or `data:` link into a ticket staff read.

`FileUpload` is component type 19, new enough that a Discord client which does not understand it rejects the whole modal — taking the working text-only flow down with it. It is therefore behind `FEEDBACK_ALLOW_UPLOADS`, which **defaults to on**. If `/feedback` ever stops opening its modal, set the flag to `false` and redeploy: feedback goes back to text-only with no code change.

Confirmation is ephemeral and quotes the issue number (`#412`), not the URL. The repo is private, so a player following the link would only meet a `403`; staff correlate by number.

### Authentication

A **GitHub App** files the reports, not a personal token: the app belongs to the studio rather than to whoever set it up, so it survives staff turnover and nothing expires on a calendar.

The app's private key never calls the API. It signs a short-lived RS256 JWT, which GitHub exchanges for an **installation access token** scoped to the one repository — and that token is what posts the issue. It is cached until shortly before it expires, so a busy minute does not mint one token per report. Failures are never cached, so fixing the app and retrying works immediately.

Creating the app:

1. Settings → Developer settings → **GitHub Apps** → New GitHub App
2. Any name and description; set the Homepage URL to `https://dungeonblitzr.theminesa.studio`
3. Under **Repository permissions**, set **Issues → Read and write** and **Contents → Read and write** (Contents is what stores uploaded screenshots and videos on the attachment branch). Changing permissions on an existing app needs the new permission **accepted on the installation** (Settings → Integrations → GitHub Apps → Review request) before it takes effect.
4. Under **Where can this app be installed?**, choose *Only on repositories owned by* `theminesastudios`
5. Create the app, then **Generate a private key** and download the `.pem`
6. **Install App** on `private-dungeon-blitz-r`, and copy the installation ID from the URL

This is deliberately separate from `GITHUB_TOKEN`, which backs the sponsor and contributor lookups: one credential cannot read sponsorship data and write issues.

### Environment

- `GITHUB_APP_ID` — the app's client ID (Settings → your app).
- `GITHUB_APP_INSTALLATION_ID` — from the install confirmation URL.
- `GITHUB_APP_PRIVATE_KEY` — the downloaded `.pem` contents. A dashboard field is one line, so paste it with `\n` escapes (or real newlines); the bot normalises both, and strips stray wrapping quotes. A key it cannot parse is reported as a setup error rather than failing silently.
- `GITHUB_ISSUES_REPO_OWNER` / `GITHUB_ISSUES_REPO_NAME` — optional, default `theminesastudios` / `private-dungeon-blitz-r`.
- `FEEDBACK_COOLDOWN_MS` — optional, default 10 minutes. A malformed or negative value falls back to the default rather than disabling the guard; set `0` deliberately to lift it. `BUG_REPORT_COOLDOWN_MS` is still read as a legacy fallback.
- `FEEDBACK_ALLOW_UPLOADS` — optional, default on. Set `false` to drop the screenshot upload from the modal; see [Screenshots and videos](#screenshots-and-videos) for why the escape hatch exists. `BUG_REPORT_ALLOW_UPLOADS` is still read as a legacy fallback.
- `FEEDBACK_ATTACHMENT_BRANCH` — optional, default `bug-report-attachments`. The tracker branch uploaded files are committed to. `BUG_REPORT_ATTACHMENT_BRANCH` is still read as a legacy fallback.

Missing or unusable app credentials make the command reply "Feedback is not set up on the bot right now". A `404` from the token endpoint almost always means the app is not installed on the repository, or the installation ID is stale after a reinstall.

Cooldowns live in the `bugReports` collection of the profile database (`PROFILE_MONGODB_DB_NAME`, default `minidb`), keyed by Discord ID, alongside a short history of what that player filed; the collection keeps its original name so existing cooldowns carry over. A cooldown lookup that fails **allows** the feedback and logs — a database outage must not take player feedback down with it.

## Game wallet database

The wallet commands use `MONGODB_URI` by default and read the `saves` collection, where each document holds one game user's `characters[]`, joined to the `accounts` collection for the owner's Discord id and username. A save whose account has no `discordId` is not a player and is left out of every lookup; the legacy flat `minidb` / `wallets` snapshot documents are no longer read. Production deployments are sourced from the repository's `main` branch. A separate game database can be selected with:

- `GAME_MONGODB_URI`
- `GAME_MONGODB_DB_NAME`
- `MONGODB_SAVES_COLLECTION` (default `saves`)
- `MONGODB_ACCOUNTS_COLLECTION` (default `accounts`)

### Current quest

The save stores missions by id and state; `/player` and the character view show the tracked mission (state 1 or 2), preferring the story quest. Mission names come from `src/data/missions.ts`, generated from the game's `MissionTypes.json`:

```bash
npx tsx scripts/export-missions.ts ../private-dungeon-blitz-r/src/server/data/MissionTypes.json
```

### Character rename and delete

A character's save is held in memory by the game server while its player is online, so the bot never edits it directly. It calls two admin routes on the game server with the shared admin secret:

- `POST /api/admin/character/rename` `{ userId, characterName, newName, cost, requestedByDiscordId }` → `{ ok, oldName, newName, idolsBefore, idolsAfter }`. The game server checks and charges the `cost` (500 Mammoth Idols, account-wide) in the same step as the rename.
- `POST /api/admin/character/delete` `{ userId, characterName, requestedByDiscordId }` → `{ ok, characterName, remaining }`.

A refusal is `{ error, code }` with `code` one of `online` (the player must log out first), `name-taken`, `invalid-name`, `insufficient-idols` or `not-found`. Until the game server has these routes, the buttons answer that the game server could not be reached and nothing changes.

### Emojis

The class, discipline and currency icons are exported from the client SWFs with FFDec into `public/assets/emojis/` (`SOURCES.md` there records each symbol), then uploaded as application emojis:

```bash
npx tsx scripts/sync-emojis.ts
```

It uploads only the names the application does not have yet and rewrites `src/ui/emojiIds.ts`. Every icon has a unicode fallback in `src/ui/emojis.ts`, so the bot renders fine before the upload.

## Game account database

`/account create` writes the complete account and save records to the game MongoDB database after Discord OAuth verifies the invoking user's email. It uses `GAME_MONGODB_URI` (falling back to `MONGODB_URI`) and `GAME_MONGODB_DB_NAME` (falling back to `MONGODB_DB_NAME`, then `minidb`). The legacy sponsor database variable `MONGO_DB_NAME` is deliberately not used for game accounts. Optional collection overrides are:

- `MONGODB_ACCOUNTS_COLLECTION` (default `accounts`)
- `MONGODB_SAVES_COLLECTION` (default `saves`)
- `MONGODB_COUNTERS_COLLECTION` (default `counters`)

Account OAuth state is HMAC-signed with `ACCOUNT_OAUTH_STATE_SECRET`, or with `DISCORD_CLIENT_SECRET` when a dedicated state secret is not configured. Links expire after 10 minutes and can only be completed by the Discord user who invoked `/account create`. `/authorize` links are signed the same way (`OAUTH_STATE_SECRET` first, then the same fallbacks) and carry which connection they authorize, so one callback route serves both flows while keeping them apart.

## Game health monitoring

The bot exposes an independent health check for the game host at `/api/game-health`. It resolves the game hostname, fetches a site page over **both HTTP and HTTPS**, inspects the TLS certificate on :443, and probes both game sockets (843 policy server, 8080 game protocol) **from Cloudflare's network** — a vantage point that catches DNS and routing outages that look perfectly healthy from the server itself. The 2026-09 outage, where the `dungeonblitzr` A record went missing during a DNS migration and nobody noticed for hours, is what this guards against; the HTTPS/TLS checks cover the 2026-09-20 addition of Caddy on 443 — a dead Caddy, a closed 443, or an unrenewed certificate all alert.

Verdicts:

- **down** — DNS does not resolve/point at the expected IP, or the HTTP page fails. Everything else being up cannot make this less than down.
- **degraded** — the HTTPS page fails, the TLS certificate is expired or fails verification, or either game socket is dead. Some or all players cannot get in even though the deployment answers.
- **healthy** — everything answers. A certificate inside the expiry warn window still reads healthy but sends a one-time ⚠️ warning (and a ✅ confirmation when it is renewed), because Caddy normally renews automatically and the alert exists to catch that silently stopping.

A summary JSON is returned to any caller; alerting is only evaluated for authenticated requests:

- On a down/degraded verdict it sends one alert, repeats hourly (`GAME_HEALTH_REMINDER_MINUTES`), and sends one recovery message when the host is healthy again. Alert state is deduped in MongoDB (`game_health_state` collection).
- The game server pings the endpoint every 5 minutes (`HEALTH_PING_URL`/`HEALTH_PING_SECRET` in the game server's `.env`), and a Cloudflare cron hits it daily as a VM-independent fallback. Requests authenticated with `HEALTH_CHECK_SECRET` (or `CRON_SECRET`, which the scheduled Worker supplies internally) arm alerting.

To receive the alerts, set exactly one of these in the bot deployment:

- `GAME_HEALTH_WEBHOOK_URL` — a Discord webhook URL; or
- `GAME_HEALTH_ALERT_DISCORD_ID` — your Discord user ID (the bot DMs you; requires `DISCORD_BOT_TOKEN`, already set).

Optional: `GAME_HEALTH_EXPECTED_IP` overrides the expected VM address (default `2.31.166.155`, the Hetzner game host), and `GAME_HEALTH_REMINDER_MINUTES` caps the reminder cadence.

And set the same secret value as the game server's `HEALTH_PING_SECRET` in the bot's `HEALTH_CHECK_SECRET`.

## Server control (`/server`) and the daily restart

`/server` is a private container showing what the live server is doing and letting an
administrator redeploy it onto another branch. It reads three routes on the game server
(`api/admin/server/*`, implemented in the game repository's `src/server/integrations/ServerDeployApi.ts`):

| Route | What it answers |
| --- | --- |
| `GET /api/admin/server/state` | the checkout and deploy branch, the running commit and build, uptime, online players, whether the checkout is dirty or held, and any restart already scheduled |
| `GET /api/admin/server/branches` | every branch `origin` has, straight from `git ls-remote --heads origin` on the VM |
| `POST /api/admin/server/restart` | `{ branch?, seconds?, force?, dryRun?, requestedBy? }` — warns players, then restarts onto the branch (default: the deployed one, `seconds` default 60) |
| `POST /api/admin/server/restart/cancel` | stops a restart that has not fired yet |

The branch list is deliberately the VM's own view rather than a GitHub query: it can only
ever offer a branch the server is able to fetch, and the bot needs no repository token for
it. A restart is the documented operator procedure run by the server itself
(`DEPLOY_BRANCH=<branch> pm2 restart dungeon-mp --update-env`, then `tools/vm-start.sh`
fetches, builds into `dist.next` and swaps it in), issued by a detached job so the process
being replaced does not have to stay alive for it. A failed pull or build leaves the last
good `dist/` running.

Refusals are the game server's own words, shown in the panel: `409` when a maintenance hold
is set (release it with `--release`, or `force`), `404` for a branch `origin` does not have,
`429` after three restart requests in a minute.

### Daily restart at 03:00 UTC

`wrangler.jsonc` schedules `/api/server-maintenance` at `0 3 * * *`; the scheduled
Worker invocation supplies `CRON_SECRET` internally. It asks the game server for exactly what `/server` asks for: the one-minute
warning every connected player sees in game, then a restart onto the branch that is already
deployed. That is what keeps the running build from silently drifting behind the branch.

The endpoint is also callable by hand with `DISCORD_MAINTENANCE_API_SECRET` or
`HEALTH_CHECK_SECRET`:

```bash
# What would the 03:00 restart do?
curl -s -H "Authorization: Bearer $CRON_SECRET" "https://<deployment>/api/server-maintenance?dryRun=true"

# Run it now, disarmed or not.
curl -s -H "Authorization: Bearer $CRON_SECRET" "https://<deployment>/api/server-maintenance?run=now"
```

| Knob | Meaning |
| --- | --- |
| `DAILY_RESTART_ENABLED=false` | disarms the schedule; `?run=now` still runs it |
| `DAILY_RESTART_WARNING_SECONDS` | warning length (default 60) |
| `?branch=`, `?seconds=`, `?dryRun=true`, `?force=yes` | steer a manual run |

A cron can fire close to rather than exactly at 03:00, so the warning players see is the reliable part, not the wall-clock minute. Every run — scheduled,
rehearsed or refused — is recorded in the operator log channel as `deploy-scheduled`,
`deploy-cancelled` or `deploy-failed`, next to the `started` line the restart produces.

### Logging

Server logs are one line per event, `[scope] event key=value …`, written once when the
outcome is known (`src/utils/logger.ts`). Interactions log their command or component name,
the invoking user, the guild, the outcome and how long Discord waited; the deploy routes log
the branch, commit, players warned and duration. No request body, secret or stack trace is
logged — those are what turn a serverless log view into noise.

## Discord Game Stats Widget

Linked players can show their Dungeon Blitz character on their Discord profile. Discord renders the widget from a profile record this bot writes through the [Application Identity Profile API](https://docs.discord.com/developers/resources/application-identity-profile) — Discord never reads the game server, so the bot has to push each player's data.

The identity is: Discord user id = the account's `discordId`, provider-issued user id = the account's game `user_id`. That is a 1:1 mapping of what `/account create` already stores, so no extra linking step is needed.

### Why some widget fields stay empty

The game persists a character's name, class, level and currencies, but **not** lifetime wins, kills, deaths, games or playtime — a run's deaths live only inside that run (`DungeonRunStats`), and the save keeps only per-character wallet values. The sync therefore maps the fields that have real data and leaves `total_wins`, `total_games`, `total_kills`, `total_assists`, `total_deaths`, `playtime_hours` and `rank_name` unset rather than filling them with invented numbers. Track those counters in the save (or a stats collection) and the sync can start sending them.

### Dynamic field keys

Configure the widget's **User Data** fields to these keys; renaming one in the portal without renaming it in `GAME_STATS_DYNAMIC_FIELDS` (`src/utils/gameStatsSync.ts`) silently stops rendering it.

| Field key | Value |
| --- | --- |
| `featured_played_character` | The player's highest-level character name |
| `featured_played_character_image` | That character's portrait, from `<GAME_SERVER_BASE_URL>/portraits/<name>.png` (omit when no base URL is configured) |
| `character_class` | Featured character's class |
| `master_class` | Featured character's discipline (`Flameseer`, `Soulthief`, …), from the save's numeric `MasterClass`; omitted while none is chosen, so give the field a fallback |
| `character_level` | Featured character's level |
| `highest_level` | Highest level on the account |
| `gold`, `mammoth_idols`, `dragon_keys`, `dragon_ore`, `silver_sigils` | Featured character's wallet |
| `character_count` | Characters on the save |
| `season` | Optional, from `GAME_STATS_SEASON` |

### Portal setup

1. [Claim the game](https://docs.discord.com/developers/platform/claim-your-game), then open **Games → Widget** in the Developer Portal.
2. Choose a layout for **Widget Top**, **Widget Bottom** and **Add Widget Preview** (all three are required before publishing).
3. In each layout's **Content** tab, set the stat fields to **User Data** with the keys above. Number fields accept the numeric keys; the portrait field must be a media field pointing at `featured_played_character_image`.
4. Optional: enable a field's **Fallback** (for example `rank_name` → `"Unranked"`) so the widget still renders for players without data.
5. Upload any images you reference on the **Assets** page and set them to **Public** — non-public assets render as skeleton placeholders.
6. Use the **Sample Data** tab to preview, then **Publish** when all three surfaces are configured.

Unpublished widgets can still be tested by your developer team, so the endpoint below is worth running before you publish.

### Scope and re-linking

Widget writes need a player who authorized the application with `application_identities.write`. It is requested only while the widget scope is switched on, and that switch lives in **one place**: `WIDGET_SCOPE_ENABLED` on the game server. Both Discord flows read it — the game server for its own login/link URL, and this bot for `/account create` and the verification page, read from `/api/auth/discord/config` — so they cannot drift into asking for different scopes.

It is off by default because Discord approves game stats per application, an unapproved application is refused the scope with `invalid_scope`, and that refusal fails the **entire** authorization — so asking unconditionally stopped `/account create` and the in-game Discord login from working at all, with nothing a player could do about it.

The bot reads the switch fail-closed: an unreachable game server means account scopes only, which can only ever under-ask. The answer is cached for five minutes. Once Discord approves the application, set `WIDGET_SCOPE_ENABLED=1` on the game server and restart it, then have players re-link to pick the scope up.

`/authorize` is the re-link that does not recreate anything: it hands out an owner-bound link asking for one connection's scopes (the widget's own link asks for `application_identities.write`, and only while the switch is on), so a player who linked before the widget existed can grant it with one click. The scopes for the other connections are the Social SDK's — `sdk.social_layer_presence` for friends and rich presence, `sdk.social_layer` for lobbies and chat — and Discord documents them as already covering `application_identities.write`, which is why a player who authorizes either one is also reported as widget-authorized. The result page names the connections Discord actually granted, records them on the account, and publishes the widget profile immediately; it also spells out the step only the player can take, adding the widget to their profile: **profile → Add Widget → Dungeon Blitz → Add to profile**.

### When the widget is empty, or the profile will not save

Discord puts four independent gates in front of a widget, and from the player's side they all
look the same. `/admin widget [player]` checks all four and names the one that is closed:

| Gate | Cleared where |
| --- | --- |
| The application is approved for game stats | Developer Portal: Social SDK enabled, game claimed |
| `WIDGET_SCOPE_ENABLED` is on | the game server's environment, then restart it |
| The player granted `application_identities.write` | the player runs `/authorize connection:widget` |
| The bot has written profile data | `/authorize` publishes on link; later refreshes come from `/api/game-stats/sync` |

While the switch is off, every `/authorize` link asks for account scopes only, so no player can
hold the write scope: Discord has no game stats for anyone, and the widget renders the portal's
**Sample Data** (or its field fallbacks) instead of real values.

Two further Discord-side requirements matter when a profile refuses to save:

1. **The widget has to be published.** Choose a layout for **Widget Top**, **Widget Bottom** and
   **Add Widget Preview**, fill in their required fields and press **Publish**. Until then it is a
   draft, and Discord only lets *members of the application's team* add a draft — with Developer
   Mode on. Team **roles** do not enter into it (a `Read Only` member can add a draft just like the
   owner; the role only limits portal editing), and a player who is not on the team cannot add one
   at all. That is why a draft can appear to work for the developers and fail for everyone else.
2. **The account has to be linked first.** A player can only add a game widget to a profile once
   their account is linked with `application_identities.write` — the same gate as the `/authorize`
   link above.

The widget portrait comes from the game server's `/portraits/<name>.png`. Discord requires media
URLs to be reachable from the public internet, so a character whose portrait has not been
published yet renders the portal's fallback asset instead.

While the switch is off no player holds the write scope, so widget writes are refused with `403`. That `403` now means "this **application** is not authorized for game stats" — Discord approves that per application, not per player — rather than "this player must re-link with `/account create`". The sync reports those players as `needs-authorization`.

Both linking flows still publish the profile immediately after a successful link, so a player's widget fills in without waiting for a scheduled sync once the scope is granted.

### When Discord refuses the scope (`invalid_scope`)

`application_identities.write` is **not** in Discord's public scope list: game stats are approved per application, and an app that has not been approved is refused with `error=invalid_scope` on the OAuth redirect. The same gate hides the Application Identity routes — Discord answers the generic route-not-found body (`{"message":"404: Not Found","code":0}`) where the documented permissions failure is a `403`.

`checkGameStatsAccess()` in `src/utils/gameStatsProfile.ts` tells those apart, and `/account create` uses it: when Discord answers `invalid_scope`, the callback probes the application's access before rendering the failure page, logs the finding, and names the portal fix instead of handing the player a code they cannot act on.

| State | Discord answered | Meaning |
| --- | --- | --- |
| `authorized` | `200` | the application may read and write game stats |
| `not-authorized` | `403` | game stats must be enabled for the application |
| `not-enabled` | `404`, generic body | the application has no game-stats access at all |
| `bad-credentials` | `401` | `DISCORD_BOT_TOKEN` was rejected |
| `unknown` | anything else, or unreachable | reported, never thrown |

Clearing `not-enabled` is a Developer Portal step (agree to the Social SDK Terms, claim the game), not an environment variable. It no longer blocks account creation — the scope is not requested — but nothing can be written to a widget until Discord approves the application.

### Environment

- `DISCORD_APPLICATION_ID` (or `DISCORD_CLIENT_ID`) and `DISCORD_BOT_TOKEN` — required; the bot token needs no extra permission for this API.
- `GAME_SERVER_BASE_URL` — the game server's public base URL (`http://dungeonblitzr.theminesa.studio`). Without it, no portrait URL is sent and the image field falls back.
- `GAME_STATS_SYNC_SECRET` — shared secret for the sync endpoint. `CRON_SECRET` is accepted as a fallback and is supplied internally for scheduled Worker invocations.
- `GAME_STATS_SEASON` — optional, sent as `season` for every player.

### Running the sync

`POST /api/game-stats/sync` (GET works too, so a scheduler can call it) refreshes widget profiles for linked players. Each call is bounded and reports what it did:

```bash
# One player, dry run: prints the payload without writing anything.
curl -s -X POST https://<deployment>/api/game-stats/sync \
  -H "Authorization: Bearer $GAME_STATS_SYNC_SECRET" \
  -H "content-type: application/json" \
  -d '{"discordId":"1447954255452311695","dryRun":true}'

# A batch: up to `limit` players within `deadlineMs`, so it fits the 10s function limit.
curl -s -X POST https://<deployment>/api/game-stats/sync \
  -H "Authorization: Bearer $GAME_STATS_SYNC_SECRET" \
  -d '{"limit":25,"deadlineMs":8000}'
```

Responses are JSON: a single-player call returns that player's `result` (`created`, `updated`, `dry-run`, `no-linked-account`, `no-characters`, `needs-authorization` or `error`), while a batch returns `attempted`, `stopReason` (`complete`, `limit` or `deadline`) and a per-player `results` list. `stopReason: "deadline"` means "call me again", not failure. A missing secret answers `503` rather than `401`, matching the game server's admin endpoints.

Call it from a scheduler when profiles should stay current. To run it on Cloudflare, add the desired cron expression to `wrangler.jsonc` and map it in `scheduledRoutes` in `src/worker.ts`.

The sync also records its outcome on the account document as `gameStats.syncedAt`, `gameStats.state`, `gameStats.providerIssuedUserId` and `gameStats.error`, so "who is up to date" is answerable from MongoDB.

Each purchase is also written to the operator log channel, including the save document id and what each field reads *after* the write (`After write — gold: gold 12,000 → 112,000 · Save: <id>`). That line is what separates the two ways a delivery can look lost: values named there mean the rewards are in the save and something else is reading a different document or overwriting it, while a `failed` status means the write itself did not land and the credit was refunded.

A `400` mentioning `Provider user ID ... does not match existing identity record` means Discord already has a different provider id for that player. `listApplicationIdentities` and `deleteApplicationIdentity` in `src/utils/gameStatsProfile.ts` are the documented way to inspect and clear the stale identity (the last linking identity cannot be deleted).
