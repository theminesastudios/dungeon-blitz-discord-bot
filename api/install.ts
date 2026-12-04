/**
 * `/install` — the public bot invite.
 *
 * The bot can technically be invited with Discord's bare application URL, but
 * that installs it with no explicit channel permissions: `/lobby` can then be
 * unable to read the channel it is asked to link. This endpoint is the one link
 * server owners should use, because it carries the scopes and the minimum
 * channel permission the integration needs:
 *
 *   View Channel — resolve and validate the linked channel
 *
 * Chat itself is synchronized by Discord's Linked Channels through the game's
 * lobby; the bot neither posts game lines nor reads channel history itself.
 * Discord evaluates the permission as a request only: a server admin can still
 * narrow it per channel afterward, at the cost of linking that channel.
 */

const DISCORD_AUTHORIZE_URL = "https://discord.com/oauth2/authorize";

const VIEW_CHANNEL = 1n << 10n;

export const BOT_INSTALL_PERMISSIONS = VIEW_CHANNEL.toString();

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
