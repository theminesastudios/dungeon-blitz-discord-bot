import assert from "node:assert/strict";
import {
	checkGuildChatChannel,
	fetchGuildChatLinks,
	parseGuildChatLinks,
	setGuildChatLink,
} from "../src/utils/gameGuildChat.js";
import { buildGuildChatResultEmbed, buildGuildChatStatusEmbed } from "../src/commands/guild-chat.js";

/*
 * Worth pinning: a channel that cannot be linked (age-restricted, not a text
 * channel, another server) is refused before the game server is asked; the game
 * server's `status`, `relay` and `readsChannel` distinguish pending native,
 * linked native, and legacy webhook links.
 */

const GUILD = "Dragon Slayers";
const CHANNEL = "1400000000000000001";
const SERVER = "1100000000000000000";

const row = (overrides: Record<string, unknown> = {}) => ({
	guildName: GUILD,
	discordGuildId: SERVER,
	channelId: CHANNEL,
	channelName: "guild-chat",
	updatedAt: "2026-11-24T12:00:00.000Z",
	updatedBy: "Neo (<@123456789012345678>)",
	lobbyId: "1700000000000000001",
	status: "pending",
	relay: false,
	readsChannel: null,
	...overrides,
});

const webhookRow = row({ status: "linked", lobbyId: null, relay: true, readsChannel: true });
const statusField = (embed: { fields: Array<{ name: string; value: string }> }) =>
	embed.fields.find((field) => field.name === "Status")?.value;

// The server's rows: the lobby and its state ride along; an older server sends neither.
{
	const [pending, old] = parseGuildChatLinks({
		links: [row(), { guildName: "Night Watch", channelId: "1400000000000000002" }],
	});
	assert.equal(pending.lobbyId, "1700000000000000001");
	assert.equal(pending.status, "pending");
	assert.equal(old.lobbyId, null);
	assert.equal(old.status, null, "a server too old to report a status reports none");
	assert.equal(parseGuildChatLinks({ links: [row({ status: "LINKED" })] })[0].status, "linked");
	assert.equal(parseGuildChatLinks({ links: [row({ status: "weird" })] })[0].status, null);
}

const originalFetch = globalThis.fetch;
const originalBaseUrl = process.env.GAME_SERVER_BASE_URL;
const originalSecret = process.env.DISCORD_MAINTENANCE_API_SECRET;
const originalBotToken = process.env.DISCORD_BOT_TOKEN;

try {
	process.env.GAME_SERVER_BASE_URL = "https://game.example.com/";
	process.env.DISCORD_MAINTENANCE_API_SECRET = "test-secret";
	process.env.DISCORD_BOT_TOKEN = "bot-token";

	// The channel checks, against a Discord that answers the bot.
	const channels: Record<string, unknown> = {
		[CHANNEL]: { id: CHANNEL, type: 0, guild_id: SERVER, name: "guild-chat" },
		"1400000000000000003": { id: "1400000000000000003", type: 0, guild_id: SERVER, nsfw: true },
		"1400000000000000004": { id: "1400000000000000004", type: 2, guild_id: SERVER },
		"1400000000000000005": { id: "1400000000000000005", type: 0, guild_id: "1199999999999999999" },
	};
	globalThis.fetch = async (input) => {
		const id = String(input).split("/").pop() ?? "";
		return channels[id]
			? new Response(JSON.stringify(channels[id]), { status: 200 })
			: new Response("{}", { status: 404 });
	};
	const ok = await checkGuildChatChannel(CHANNEL, { guildId: SERVER });
	assert.equal(ok.ok, true, "a plain text channel of this server is linkable");
	const nsfw = await checkGuildChatChannel("1400000000000000003", { guildId: SERVER });
	assert.equal(nsfw.ok, false);
	assert.match(!nsfw.ok ? nsfw.reason : "", /age-restricted/, "not an age-restricted channel");
	assert.equal((await checkGuildChatChannel("1400000000000000004", { guildId: SERVER })).ok, false, "not a voice channel");
	assert.equal((await checkGuildChatChannel("1400000000000000005", { guildId: SERVER })).ok, false, "not another server's channel");
	assert.equal((await checkGuildChatChannel("1400000000000000009", { guildId: SERVER })).ok, false, "not one the bot cannot see");

	// The game server reports the webhook link before an explicit relink.
	let sent: { url: string; body: any; auth: string } | null = null;
	globalThis.fetch = async (input, init) => {
		if ((init?.method ?? "GET") === "GET") {
			assert.equal(String(input), "https://game.example.com/api/admin/guild-chat");
			return new Response(JSON.stringify({ links: [webhookRow] }), { status: 200 });
		}
		sent = {
			url: String(input),
			body: JSON.parse(String(init?.body ?? "{}")),
			auth: String((init?.headers as Record<string, string>)?.Authorization ?? ""),
		};
		return new Response(JSON.stringify({ links: [row()] }), { status: 200 });
	};
	const [webhookLink] = await fetchGuildChatLinks();
	const webhookStatus = buildGuildChatStatusEmbed(GUILD, webhookLink);
	assert.equal(statusField(webhookStatus), "Linked — legacy webhook relay");
	assert.match(webhookStatus.description ?? "", /doesn't require the launcher/);
	assert.match(webhookStatus.description ?? "", /Run `\/lobby guild` with this channel again to switch to Discord Linked Lobby/);

	const result = await setGuildChatLink({
		guildName: GUILD,
		guildId: SERVER,
		channelId: CHANNEL,
		channelName: "guild-chat",
		requestedBy: "Neo (<@123456789012345678>)",
	});
	assert.equal(result.outcome, "stored");
	assert.equal(sent!.url, "https://game.example.com/api/admin/guild-chat");
	assert.equal(sent!.auth, "Bearer test-secret");
	assert.equal(sent!.body.requestedBy, "Neo (<@123456789012345678>)", "the server checks the Guild Master named here");

	// Relinking returned a new native lobby, not a live channel.
	const pendingEmbed = buildGuildChatResultEmbed(GUILD, result, { channelId: CHANNEL });
	assert.match(pendingEmbed.description ?? "", /Discord Linked Lobby/);
	assert.match(pendingEmbed.description ?? "", /Guild Master: open Dungeon Blitz from the launcher, signed in to Discord with the same account/);
	assert.doesNotMatch(pendingEmbed.description ?? "", /older version|webhook/);
	assert.match(pendingEmbed.description ?? "", /nothing reaches the channel/);
	assert.ok(
		!JSON.stringify(pendingEmbed.fields).includes('"Linked"'),
		"the Status field does not read linked",
	);
	assert.equal(pendingEmbed.title, "Guild chat link pending", "and the headline does not claim it is linked");
	const pendingStatus = buildGuildChatStatusEmbed(GUILD, parseGuildChatLinks({ links: [row()] })[0]);
	assert.equal(statusField(pendingStatus), "Pending — Discord Linked Lobby");
	assert.match(pendingStatus.description ?? "", /Guild Master: open Dungeon Blitz from the launcher, signed in to Discord/);

	const legacyEmbed = buildGuildChatResultEmbed(
		GUILD,
		{ outcome: "stored", links: parseGuildChatLinks({ links: [row({ status: undefined, lobbyId: undefined })] }) },
		{ channelId: CHANNEL },
	);
	assert.doesNotMatch(legacyEmbed.description ?? "", /launcher|lobby/, "a server without lobby state is not described as one");
	assert.match(legacyEmbed.description ?? "", /stored/);
	assert.equal(legacyEmbed.title, "Guild chat link stored", "and its headline does not claim it is live");

	const linkedEmbed = buildGuildChatResultEmbed(
		GUILD,
		{ outcome: "stored", links: [webhookLink] },
		{ channelId: CHANNEL },
	);
	assert.equal(statusField(linkedEmbed), "Linked — legacy webhook relay");
	assert.match(linkedEmbed.description ?? "", /under each member's character name/, "a webhook link says how the channel works");
	assert.match(linkedEmbed.description ?? "", /browser, Discord or launcher/, "and that it works everywhere");
	assert.doesNotMatch(linkedEmbed.description ?? "", /Message Content/);
	assert.match(linkedEmbed.description ?? "", /Officer chat stays in game/);
	assert.equal(linkedEmbed.title, "Guild chat linked");

	const oneWayEmbed = buildGuildChatResultEmbed(
		GUILD,
		{ outcome: "stored", links: parseGuildChatLinks({ links: [{ ...webhookRow, readsChannel: false }] }) },
		{ channelId: CHANNEL },
	);
	assert.match(oneWayEmbed.description ?? "", /Message Content intent/, "a bot that cannot read the channel says so");
	assert.doesNotMatch(oneWayEmbed.description ?? "", /Messages from the channel reach guild chat/);

	const nativeLinks = parseGuildChatLinks({ links: [row({ status: "linked" })] });
	const nativeEmbed = buildGuildChatResultEmbed(
		GUILD,
		{ outcome: "stored", links: nativeLinks },
		{ channelId: CHANNEL },
	);
	assert.equal(nativeEmbed.title, "Guild chat linked");
	assert.equal(statusField(nativeEmbed), "Linked — Discord Linked Lobby");
	assert.match(nativeEmbed.description ?? "", /from the launcher signed in to Discord talk there as themselves/);
	assert.doesNotMatch(nativeEmbed.description ?? "", /webhook|finish|run this command again/i);
	const nativeStatus = buildGuildChatStatusEmbed(GUILD, nativeLinks[0]);
	assert.equal(statusField(nativeStatus), "Linked — Discord Linked Lobby");
	assert.match(nativeStatus.description ?? "", /Officer chat stays in game/);

	const unlinkedEmbed = buildGuildChatResultEmbed(GUILD, { outcome: "stored", links: [] }, { channelId: null });
	assert.equal(unlinkedEmbed.title, "Guild chat unlinked");
	const unlinkedStatus = buildGuildChatStatusEmbed(GUILD, null);
	assert.equal(unlinkedStatus.fields.find((field) => field.name === "Linked channel")?.value, "Not linked");
	assert.match(unlinkedStatus.description ?? "", /Discord Linked Lobby/);

	const refusedEmbed = buildGuildChatResultEmbed(GUILD, {
		outcome: "failed",
		status: 502,
		error: "Discord did not create a lobby.",
	}, { channelId: CHANNEL });
	assert.equal(refusedEmbed.title, "Guild chat not linked");
	assert.match(refusedEmbed.description, /Discord did not create a lobby/);
} finally {
	globalThis.fetch = originalFetch;
	if (originalBaseUrl === undefined) delete process.env.GAME_SERVER_BASE_URL;
	else process.env.GAME_SERVER_BASE_URL = originalBaseUrl;
	if (originalSecret === undefined) delete process.env.DISCORD_MAINTENANCE_API_SECRET;
	else process.env.DISCORD_MAINTENANCE_API_SECRET = originalSecret;
	if (originalBotToken === undefined) delete process.env.DISCORD_BOT_TOKEN;
	else process.env.DISCORD_BOT_TOKEN = originalBotToken;
}

console.log("guild chat: channel checks, link state and replies hold");
