import { matchesSecret, sendJson } from "../src/utils/requestAuth.js";
import { getWorkerMongoClient } from "../src/utils/workerMongo.js";

/** Authenticated Mongo connectivity probe for deployment validation. */
function configuredSecrets(): string[] {
	return [
		(process.env.DISCORD_MAINTENANCE_API_SECRET ?? "").trim(),
		(process.env.ADMIN_API_SECRET ?? "").trim(),
	].filter(Boolean);
}

function authorized(req: any): boolean {
	const header = String(req?.headers?.authorization ?? "");
	const bearer = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
	return Boolean(bearer) && configuredSecrets().some((secret) => matchesSecret(bearer, secret));
}

export default async function handler(req: any, res: any) {
	const method = String(req?.method ?? "GET").toUpperCase();
	if (method !== "GET" && method !== "POST") {
		res.setHeader("Allow", "GET, POST");
		sendJson(res, 405, { ok: false, error: "Use GET or POST." });
		return;
	}
	if (configuredSecrets().length === 0) {
		sendJson(res, 503, { ok: false, error: "Mongo health auth is not configured." });
		return;
	}
	if (!authorized(req)) {
		sendJson(res, 401, { ok: false, error: "Unauthorized." });
		return;
	}

	const uri = process.env.GAME_MONGODB_URI?.trim() || process.env.MONGODB_URI?.trim();
	if (!uri) {
		sendJson(res, 503, { ok: false, error: "GAME_MONGODB_URI or MONGODB_URI is required." });
		return;
	}

	const started = Date.now();
	try {
		const client = await getWorkerMongoClient(uri, {
			ignoreUndefined: true,
			serverSelectionTimeoutMS: 5_000,
			connectTimeoutMS: 5_000,
		});
		const db = client.db(
			process.env.GAME_HEALTH_MONGODB_DB_NAME?.trim() ||
				process.env.GAME_MONGODB_DB_NAME?.trim() ||
				process.env.MONGODB_DB_NAME?.trim() ||
				"minidb",
		);
		await db.command({ ping: 1 }, { signal: AbortSignal.timeout(5_000) });
		sendJson(res, 200, { ok: true, latencyMs: Date.now() - started });
	} catch {
		sendJson(res, 503, { ok: false, error: "MongoDB ping failed." });
	}
}
