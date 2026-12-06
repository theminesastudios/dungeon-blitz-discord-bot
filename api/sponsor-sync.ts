import { refreshSponsorHistoryCaches } from "../src/utils/sponsorHistory.js";
import { isRequestAuthorized, sendJson } from "../src/utils/requestAuth.js";

/**
 * Half-hourly sponsor-source refresh (`wrangler.jsonc`). The refresh is global rather than
 * per-player: one GitHub/Patreon snapshot is shared by every `/packs` balance check, which
 * keeps the sources well below their rate limits while new sponsorships appear within half
 * an hour. Manual callers must use the same cron/health secret; unauthorized requests only
 * learn that the endpoint exists.
 */
export default async function handler(req: any, res: any) {
	const method = String(req?.method ?? "GET").toUpperCase();
	if (method !== "GET" && method !== "POST") {
		res.setHeader("Allow", "GET, POST");
		sendJson(res, 405, { ok: false, error: "Use GET or POST." });
		return;
	}
	if (!isRequestAuthorized(req)) {
		sendJson(res, 401, { ok: false, error: "Unauthorized." });
		return;
	}
	try {
		const result = await refreshSponsorHistoryCaches();
		sendJson(res, result.errors.length > 0 ? 207 : 200, { ok: result.errors.length === 0, ...result });
	} catch (error) {
		sendJson(res, 500, {
			ok: false,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
