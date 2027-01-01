/**
 * `/install` — the public bot invite.
 *
 * The link server owners should use, because a bare invite installs the bot with
 * no channel permissions, and `/lobby guild` then cannot link a channel. The game
 * server still carries existing webhook links with this bot's token, which needs:
 *
 *   View Channel, Read Message History — read what is written in the channel
 *   Manage Webhooks                    — post game lines under the player's name
 *
 * Native links need channel visibility, not webhook permissions. Discord treats
 * the permissions as a request: a server admin can still narrow them per channel.
 */

const DISCORD_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";

const VIEW_CHANNEL = 1n << 10n;
const READ_MESSAGE_HISTORY = 1n << 16n;
const MANAGE_WEBHOOKS = 1n << 29n;

export const BOT_INSTALL_PERMISSIONS = (VIEW_CHANNEL | READ_MESSAGE_HISTORY | MANAGE_WEBHOOKS).toString();

export function discordInstallUrl(env: NodeJS.ProcessEnv = process.env): string | null {
	const applicationId = (env.DISCORD_APPLICATION_ID || env.DISCORD_CLIENT_ID || "").trim();
	if (!/^\d{5,32}$/.test(applicationId)) return null;
	const params = new URLSearchParams({
		client_id: applicationId,
		scope: "bot applications.commands",
		permissions: BOT_INSTALL_PERMISSIONS,
	});
	return `${DISCORD_AUTHORIZE_URL}?${params.toString()}`;
}

export default function handler(_request: any, response: any) {
	const url = discordInstallUrl();
	if (!url) {
		return response.status(500).json({ error: "DISCORD_APPLICATION_ID is not configured" });
	}
	response.setHeader("Cache-Control", "public, max-age=300");
	return response.redirect(302, url);
}
