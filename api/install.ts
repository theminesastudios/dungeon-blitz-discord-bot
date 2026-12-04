/**
 * `/install` — the public bot invite.
 *
 * The bot can technically be invited with Discord's bare application URL, but
 * that installs it with no channel permissions: `/lobby` then cannot read the
 * channel it is asked to link, and the game server's relay cannot read or post
 * chat. This endpoint is the one link server owners should use, because it
 * carries the scopes and the minimum channel permissions the integration needs:
 *
 *   View Channel      — resolve and validate the linked channel
 *   Send Messages     — relay game chat when no webhook can be used
 *   Read Message History — relay Discord messages back into game chat
 *   Manage Webhooks   — post game lines under the speaker's name and avatar
 *
 * Discord evaluates those as a request only: a server admin can still narrow
 * them per channel afterward, at the cost of the relay features that need them.
 */

const DISCORD_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";

const VIEW_CHANNEL = 1n << 10n;
const SEND_MESSAGES = 1n << 11n;
const READ_MESSAGE_HISTORY = 1n << 16n;
const MANAGE_WEBHOOKS = 1n << 29n;

export const BOT_INSTALL_PERMISSIONS = (
	VIEW_CHANNEL |
	SEND_MESSAGES |
	READ_MESSAGE_HISTORY |
	MANAGE_WEBHOOKS
).toString();

function cleanEnvValue(value: string | undefined): string {
	const trimmed = value?.trim() ?? "";
	if (
		(trimmed.startsWith('"') && trimmed.endsWith('"')) ||
		(trimmed.startsWith("'") && trimmed.endsWith("'"))
	) {
		return trimmed.slice(1, -1).trim();
	}
	return trimmed;
}

export function discordInstallUrl(env: NodeJS.ProcessEnv = process.env): string | null {
	const applicationId =
		cleanEnvValue(env.DISCORD_APPLICATION_ID) || cleanEnvValue(env.DISCORD_CLIENT_ID);
	if (!/^\d{5,32}$/.test(applicationId)) return null;

	const params = new URLSearchParams({
		client_id: applicationId,
		scope: "bot applications.commands",
		permissions: BOT_INSTALL_PERMISSIONS,
	});
	return `${DISCORD_AUTHORIZE_URL}?${params.toString()}`;
}

function sendJson(response: any, status: number, body: object) {
	response.statusCode = status;
	response.setHeader("Content-Type", "application/json; charset=utf-8");
	response.end(JSON.stringify(body));
}

export default async function handler(request: any, response: any) {
	if (request.method !== "GET" && request.method !== "HEAD") {
		response.setHeader("Allow", "GET, HEAD");
		return sendJson(response, 405, { error: "Method not allowed" });
	}

	const url = discordInstallUrl();
	if (!url) {
		return sendJson(response, 500, {
			error: "DISCORD_APPLICATION_ID or DISCORD_CLIENT_ID is not configured",
		});
	}

	response.statusCode = 302;
	response.setHeader("Location", url);
	response.setHeader("Cache-Control", "public, max-age=300");
	response.end();
}
