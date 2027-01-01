import { closeBackgroundResources, runWithBackgroundContext } from "./utils/background.js";
import interactionsHandler from "../api/interactions.js";
import indexHandler from "../api/index.js";
import discordOAuthCallbackHandler from "../api/discord-oauth-callback.js";
import discordLinkCallbackHandler from "../api/discord/link/callback.js";
import installHandler from "../api/install.js";
import gameHealthHandler from "../api/game-health.js";
import gameLogHandler from "../api/game-log.js";
import mongoHealthHandler from "../api/mongo-health.js";
import gameStatsSyncHandler from "../api/game-stats/sync.js";
import githubSponsorsHandler from "../api/github-sponsors.js";
import serverMaintenanceHandler from "../api/server-maintenance.js";
import sponsorSyncHandler from "../api/sponsor-sync.js";

type LegacyHandler = (req: any, res: any) => unknown | Promise<unknown>;
type WorkerEnv = Record<string, string | undefined>;
type WorkerContext = { waitUntil: (promise: Promise<unknown>) => void };

const MAX_LEGACY_BODY_BYTES = 64 * 1024;

const legacyRoutes: Record<string, LegacyHandler> = {
	"/": indexHandler,
	"/api/index": indexHandler,
	"/install": installHandler,
	"/api/discord-linked-roles/connect": indexHandler,
	"/api/discord-oauth-callback": discordOAuthCallbackHandler,
	"/api/discord/link/callback": discordLinkCallbackHandler,
	"/api/game-health": gameHealthHandler,
	"/api/game-log": gameLogHandler,
	"/api/mongo-health": mongoHealthHandler,
	"/api/game-stats/sync": gameStatsSyncHandler,
	"/api/github-sponsors": githubSponsorsHandler,
	"/api/server-maintenance": serverMaintenanceHandler,
	"/api/sponsor-sync": sponsorSyncHandler,
};

/** Vercel's cron entries, keyed by the cron expression Cloudflare puts on the event. */
const scheduledRoutes: Record<string, string> = {
	"0 12 * * *": "/api/game-health",
	"0 3 * * *": "/api/server-maintenance",
	"*/30 * * * *": "/api/sponsor-sync",
};

function queryParams(searchParams: URLSearchParams): Record<string, string | string[]> {
	const query: Record<string, string | string[]> = {};
	for (const [key, value] of searchParams) {
		const existing = query[key];
		if (existing === undefined) query[key] = value;
		else if (Array.isArray(existing)) existing.push(value);
		else query[key] = [existing, value];
	}
	return query;
}

function requestHeaders(headers: Headers): Record<string, string> {
	return Object.fromEntries([...headers].map(([key, value]) => [key.toLowerCase(), value]));
}

/**
 * Small Vercel-style request/response shim. Keeping the operational endpoints in
 * their tested shape avoids rewriting every handler only to satisfy the host API.
 */
async function readLimitedBody(request: Request): Promise<Buffer | null> {
	const reader = request.body?.getReader();
	if (!reader) return Buffer.alloc(0);
	const chunks: Buffer[] = [];
	let total = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		total += value.byteLength;
		if (total > MAX_LEGACY_BODY_BYTES) return null;
		chunks.push(Buffer.from(value));
	}
	return Buffer.concat(chunks);
}

async function callLegacyHandler(
	handler: LegacyHandler,
	request: Request,
): Promise<Response> {
	const url = new URL(request.url);
	const limitedBody = await readLimitedBody(request);
	if (limitedBody === null) {
		return Response.json({ ok: false, error: "Body too large." }, { status: 413 });
	}
	const rawBody = limitedBody;
	const textBody = rawBody.toString("utf8");
	let parsedBody: unknown = textBody;
	if ((request.headers.get("content-type") ?? "").includes("application/json") && textBody) {
		try {
			parsedBody = JSON.parse(textBody);
		} catch {
			parsedBody = textBody;
		}
	}

	const req = {
		method: request.method,
		url: `${url.pathname}${url.search}`,
		query: queryParams(url.searchParams),
		headers: requestHeaders(request.headers),
		body: parsedBody,
		rawBody,
		async *[Symbol.asyncIterator]() {
			if (rawBody.length > 0) yield rawBody;
		},
	};

	const chunks: Buffer[] = [];
	const responseHeaders = new Headers();
	let ended = false;
	const res = {
		statusCode: 200,
		setHeader(name: string, value: string | number | readonly string[]) {
			responseHeaders.set(name, Array.isArray(value) ? value.join(", ") : String(value));
		},
		getHeader(name: string) {
			return responseHeaders.get(name);
		},
		end(body?: string | Buffer | Uint8Array) {
			if (!ended) {
				if (body !== undefined && body !== null) chunks.push(Buffer.from(body));
				ended = true;
			}
			return res;
		},
		status(code: number) {
			res.statusCode = code;
			return res;
		},
		json(payload: unknown) {
			if (!responseHeaders.has("content-type")) {
				responseHeaders.set("content-type", "application/json; charset=utf-8");
			}
			return res.end(JSON.stringify(payload));
		},
		redirect(code: number, location: string) {
			res.statusCode = code;
			responseHeaders.set("location", location);
			return res.end();
		},
	};

	try {
		await handler(req, res);
	} catch (error) {
		console.error("[worker] endpoint failed", error);
		if (!ended) {
			res.statusCode = 500;
			responseHeaders.set("content-type", "application/json; charset=utf-8");
			chunks.push(Buffer.from(JSON.stringify({ ok: false, error: "Internal server error." })));
			ended = true;
		}
	}
	if (!ended) res.end();

	return new Response(Buffer.concat(chunks), {
		status: res.statusCode,
		headers: responseHeaders,
	});
}

function normalizePath(pathname: string): string {
	if (pathname.length > 1 && pathname.endsWith("/")) return pathname.slice(0, -1);
	return pathname;
}

function trackBackgroundTasks(ctx: WorkerContext) {
	const pending: Promise<unknown>[] = [];
	return {
		pending,
		context: {
			waitUntil(promise: Promise<unknown>) {
				pending.push(promise);
				ctx.waitUntil(promise);
			},
		},
	};
}

async function closeAfterBackgroundTasks(
	context: { waitUntil: (promise: Promise<unknown>) => void },
	pending: Promise<unknown>[],
): Promise<void> {
	while (pending.length > 0) {
		await Promise.allSettled(pending.splice(0));
	}
	await closeBackgroundResources(context);
}

async function invokeScheduledRoute(
	path: string,
	env: WorkerEnv,
): Promise<Response> {
	const handler = legacyRoutes[path];
	if (!handler) return new Response(`No scheduled route for ${path}`, { status: 404 });
	// Cloudflare invokes the Worker directly, unlike Vercel Cron's HTTP call. Present
	// the configured shared secret so the endpoint's unchanged authorization path runs.
	const secret = env.CRON_SECRET ?? env.HEALTH_CHECK_SECRET ?? "";
	return callLegacyHandler(
		handler,
		new Request(`https://scheduled.worker${path}`, {
			headers: secret ? { authorization: `Bearer ${secret}` } : {},
		}),
	);
}

export default {
	async fetch(request: Request, env: WorkerEnv, ctx: WorkerContext): Promise<Response> {
		const tracked = trackBackgroundTasks(ctx);
		const response = await runWithBackgroundContext(tracked.context, async () => {
			const path = normalizePath(new URL(request.url).pathname);
			if (path === "/api/interactions") {
				return interactionsHandler(request, env, tracked.context);
			}
			const handler = legacyRoutes[path];
			if (!handler) return new Response("Not found", { status: 404 });
			return callLegacyHandler(handler, request);
		});
		ctx.waitUntil(closeAfterBackgroundTasks(tracked.context, tracked.pending));
		return response;
	},

	async scheduled(event: { cron?: string }, env: WorkerEnv, ctx: WorkerContext): Promise<void> {
		const tracked = trackBackgroundTasks(ctx);
		try {
			await runWithBackgroundContext(tracked.context, async () => {
			const path = event.cron ? scheduledRoutes[event.cron] : undefined;
			if (!path) {
				console.warn(`[worker] no scheduled route for cron ${event.cron ?? "(unknown)"}`);
				return;
			}
			const response = await invokeScheduledRoute(path, env);
			if (!response.ok) {
				console.error(
					`[worker] scheduled ${path} failed: ${response.status} ${await response.text().catch(() => "")}`,
				);
			}
			});
		} finally {
			await closeAfterBackgroundTasks(tracked.context, tracked.pending);
		}
	},
};
