import { generateOAuthUrl } from "mini-interactions/oauth2";
import { discordOAuthConfig } from "../src/utils/oauthConfig.js";
import {
	roleLinkScopes,
	resolveWidgetScopeEnabled,
} from "../src/utils/gameStatsProfile.js";
import { verifyPageHtml } from "../src/utils/oauthPages.js";

/**
 * Linked-roles landing page. The page itself only redirects into Discord; the
 * CSRF state is held in a short-lived cookie and checked by the callback.
 */
export default async function handler(_req: any, res: any) {
	const { url, state } = generateOAuthUrl(discordOAuthConfig, [
		...roleLinkScopes(await resolveWidgetScopeEnabled()),
	]);
	res.setHeader(
		"Set-Cookie",
		`mini_oauth_state=${encodeURIComponent(state)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=900`,
	);
	res.setHeader("content-type", "text/html; charset=utf-8");
	res.statusCode = 200;
	res.end(verifyPageHtml.replaceAll("{{OAUTH_URL_RAW}}", url));
}
