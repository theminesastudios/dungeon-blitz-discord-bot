import assert from "node:assert/strict";

/* `/install`: the invite asks for what linked guild chat needs, and nothing else. */

const original = { ...process.env };
// The Worker builds the OAuth config of its other routes when it loads.
process.env.DISCORD_APPLICATION_ID = "1234567890";
process.env.DISCORD_CLIENT_SECRET = "test-secret";
process.env.DISCORD_PUBLIC_KEY = "0".repeat(64);
process.env.MONGODB_URI = "mongodb://127.0.0.1:1/never-used";
const { default: worker } = await import("../src/worker.js");
const pending: Promise<unknown>[] = [];
const open = () =>
	worker.fetch(new Request("https://bot.example/install"), {}, { waitUntil: (p) => void pending.push(p) });

try {
	const response = await open();
	assert.equal(response.status, 302);
	const url = new URL(response.headers.get("location") ?? "");
	assert.equal(url.origin + url.pathname, "https://discord.com/oauth2/authorize");
	assert.equal(url.searchParams.get("client_id"), "1234567890");
	assert.equal(url.searchParams.get("scope"), "bot applications.commands");
	assert.equal(
		BigInt(url.searchParams.get("permissions") ?? "0"),
		(1n << 10n) | (1n << 16n) | (1n << 29n),
		"View Channel, Read Message History, Manage Webhooks",
	);

	delete process.env.DISCORD_APPLICATION_ID;
	delete process.env.DISCORD_CLIENT_ID;
	assert.equal((await open()).status, 500, "an unconfigured bot has no invite to send");
	await Promise.all(pending);
} finally {
	process.env = original;
}

console.log("install: the invite carries the scopes and permissions guild chat needs");
