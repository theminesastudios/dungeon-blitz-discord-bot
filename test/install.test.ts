import assert from "node:assert/strict";
import handler, {
	BOT_INSTALL_PERMISSIONS,
	discordInstallUrl,
} from "../api/install.js";

const previous = {
	applicationId: process.env.DISCORD_APPLICATION_ID,
	clientId: process.env.DISCORD_CLIENT_ID,
};

async function request(method = "GET") {
	const headers: Record<string, string> = {};
	let payload = "";
	const response: any = {
		statusCode: 0,
		setHeader: (name: string, value: string) => {
			headers[name.toLowerCase()] = value;
		},
		end: (value?: string) => {
			payload = value ?? "";
		},
	};
	await handler({ method, headers: {} }, response);
	return {
		status: response.statusCode as number,
		headers,
		body: payload ? JSON.parse(payload) : null,
	};
}

try {
	process.env.DISCORD_APPLICATION_ID = ' "1447954255452311695" ';
	delete process.env.DISCORD_CLIENT_ID;

	const url = discordInstallUrl();
	assert.ok(url, "a quoted application id still builds an invite");
	const parsed = new URL(url!);
	assert.equal(parsed.origin + parsed.pathname, "https://discord.com/oauth2/authorize");
	assert.equal(parsed.searchParams.get("client_id"), "1447954255452311695");
	assert.equal(parsed.searchParams.get("scope"), "bot applications.commands");
	assert.equal(parsed.searchParams.get("permissions"), BOT_INSTALL_PERMISSIONS);
	assert.equal(BOT_INSTALL_PERMISSIONS, "536939520", "view, send, history and webhook permissions");

	const redirect = await request();
	assert.equal(redirect.status, 302);
	assert.equal(redirect.headers.location, url);
	assert.equal(redirect.headers["cache-control"], "public, max-age=300");

	delete process.env.DISCORD_APPLICATION_ID;
	process.env.DISCORD_CLIENT_ID = "1447954255452311695";
	assert.ok(discordInstallUrl(), "the client id alias works too");

	delete process.env.DISCORD_CLIENT_ID;
	const missing = await request();
	assert.equal(missing.status, 500);
	assert.match(String(missing.body?.error), /DISCORD_APPLICATION_ID/);

	const unsupported = await request("POST");
	assert.equal(unsupported.status, 405);
	assert.equal(unsupported.headers.allow, "GET, HEAD");
} finally {
	for (const [key, value] of [
		["DISCORD_APPLICATION_ID", previous.applicationId],
		["DISCORD_CLIENT_ID", previous.clientId],
	] as const) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
}

console.log("install endpoint checks passed");
