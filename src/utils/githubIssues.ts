import { createSign } from "node:crypto";
import { MongoClient, type Collection } from "mongodb";
import { getWorkerMongoClient } from "./workerMongo.js";
import { errorMessage, logError, logWarn } from "./logger.js";

/**
 * Player feedback filed from Discord into the private issue tracker.
 *
 * Authentication is a GitHub App, not a personal token: the app belongs to the
 * studio rather than to whoever set it up, so it survives staff turnover and
 * nothing expires on a calendar. Its private key only ever signs a short-lived
 * JWT, which is exchanged for an installation access token scoped to the one
 * repository — the same reason the sponsor/contributor `GITHUB_TOKEN` is kept
 * separate, so neither credential can do the other's job.
 */

const DEFAULT_REPO_OWNER = "theminesastudios";
const DEFAULT_REPO_NAME = "private-dungeon-blitz-r";
const GITHUB_API_VERSION = "2026-03-10";
const GITHUB_API_URL = "https://api.github.com";

/** Label applied to reports, so Discord filings are filterable. */
const REPORT_LABEL = "from-discord";

/** Well inside an interaction's budget: a stalled GitHub must surface as an error, not a hang. */
const GITHUB_REQUEST_TIMEOUT_MS = 8_000;

/** GitHub caps an app JWT at 10 minutes; stay well inside that. */
const APP_JWT_TTL_SECONDS = 540;

/** Backdate the JWT to absorb clock skew between here and GitHub. */
const APP_JWT_CLOCK_SKEW_SECONDS = 60;

/** Installation tokens last an hour; renew this far ahead so a request never races expiry. */
const INSTALLATION_TOKEN_REFRESH_MARGIN_MS = 60_000;

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

/** How many past reports to keep per player as a triage breadcrumb. */
const REPORT_HISTORY_LIMIT = 10;

/** Mirrors the driver's own timeouts: a dead database must fail fast. */
const MONGO_SERVER_SELECTION_TIMEOUT_MS = 5_000;
// workerd can leave a wire response unread without rejecting it; bound each
// operation because socketTimeoutMS itself breaks MongoDB there.
const MONGO_OPERATION_TIMEOUT_MS = 5_000;

export type FeedbackType = "bug" | "feature";

export type IssueFailureReason =
	| "not-configured"
	| "unauthorized"
	| "forbidden"
	| "not-found"
	| "rate-limited"
	| "invalid"
	| "unavailable";

export type CreateIssueResult =
	| { ok: true; number: number; url: string }
	| { ok: false; reason: IssueFailureReason; detail: string };

/* ------------------------------------------------------------------
 * GitHub App authentication
 *
 * The app's private key signs a short-lived JWT, which GitHub exchanges for an
 * installation access token. That token — not the key — is what actually calls
 * the API, and it is cached until shortly before it expires so a busy minute
 * does not mint one token per report.
 * ------------------------------------------------------------------ */

export type AppAuthResult =
	| { ok: true; token: string }
	| { ok: false; reason: IssueFailureReason; detail: string };

export function getAppConfig(): {
	appId: string | null;
	installationId: string | null;
	privateKey: string | null;
} {
	const rawKey = process.env.GITHUB_APP_PRIVATE_KEY?.trim();
	return {
		appId: process.env.GITHUB_APP_ID?.trim() || null,
		installationId: process.env.GITHUB_APP_INSTALLATION_ID?.trim() || null,
		// A PEM in a single-line env var keeps its newlines as literal "\n", and shells
		// that wrap values in quotes leave the quotes behind. Undo both, or node:crypto
		// rejects the key and every report fails with an opaque "Invalid key data".
		privateKey: rawKey ? normalizePrivateKey(rawKey) : null,
	};
}

export function normalizePrivateKey(raw: string): string {
	const unquoted = raw.replace(/^["']|["']$/g, "");
	return unquoted.includes("\\n") ? unquoted.replace(/\\n/g, "\n") : unquoted;
}

function base64url(value: string | Buffer): string {
	return Buffer.from(value).toString("base64url");
}

/** RS256 JWT identifying the app itself, which is what mints installation tokens. */
function createAppJwt(config: { appId: string; privateKey: string }): string {
	const now = Math.floor(Date.now() / 1000);
	const header = base64url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
	const payload = base64url(
		JSON.stringify({
			iat: now - APP_JWT_CLOCK_SKEW_SECONDS,
			exp: now + APP_JWT_TTL_SECONDS,
			iss: config.appId,
		}),
	);
	const signature = createSign("RSA-SHA256")
		.update(`${header}.${payload}`)
		.sign(config.privateKey, "base64url");
	return `${header}.${payload}.${signature}`;
}

type CachedInstallationToken = { token: string; expiresAtMs: number };

let cachedInstallationToken: CachedInstallationToken | null = null;
/** Held while a token is being minted, so a burst of reports mints one, not one each. */
let installationTokenPromise: Promise<AppAuthResult> | null = null;

/** Exposed for tests; production callers go through `getInstallationToken`. */
export function __resetInstallationTokenCache() {
	cachedInstallationToken = null;
	installationTokenPromise = null;
}

async function requestInstallationToken(): Promise<AppAuthResult> {
	const { appId, installationId, privateKey } = getAppConfig();
	if (!appId || !installationId || !privateKey) {
		return {
			ok: false,
			reason: "not-configured",
			detail:
				"GITHUB_APP_ID, GITHUB_APP_INSTALLATION_ID and GITHUB_APP_PRIVATE_KEY must all be set.",
		};
	}

	let jwt: string;
	try {
		jwt = createAppJwt({ appId, privateKey });
	} catch (error) {
		return {
			ok: false,
			reason: "not-configured",
			detail: `GITHUB_APP_PRIVATE_KEY is not a usable PEM key: ${errorMessage(error)}`,
		};
	}

	let response: Response;
	try {
		response = await fetch(
			`${GITHUB_API_URL}/app/installations/${encodeURIComponent(installationId)}/access_tokens`,
			{
				method: "POST",
				headers: {
					Authorization: `Bearer ${jwt}`,
					Accept: "application/vnd.github+json",
					"X-GitHub-Api-Version": GITHUB_API_VERSION,
					"User-Agent": "dungeon-blitz-discord-bot",
				},
				signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
			},
		);
	} catch (error) {
		return { ok: false, reason: "unavailable", detail: errorMessage(error) };
	}

	const text = await response.text();

	if (!response.ok) {
		let detail = text;
		try {
			const parsed = JSON.parse(text) as GitHubIssueResponse;
			if (parsed.message) detail = gitHubFailureDetail(text, parsed);
		} catch {
			// Non-JSON body; the raw text is the best available detail.
		}
		// A 404 here almost always means the app is not installed on the repository,
		// or the installation id is stale after a reinstall.
		return { ok: false, reason: reasonForStatus(response.status, detail), detail };
	}

	let parsed: { token?: string; expires_at?: string };
	try {
		parsed = JSON.parse(text) as { token?: string; expires_at?: string };
	} catch {
		return { ok: false, reason: "unavailable", detail: "GitHub returned a non-JSON response." };
	}
	if (!parsed.token) {
		return { ok: false, reason: "unavailable", detail: "GitHub returned no installation token." };
	}

	const expiresAtMs = parsed.expires_at ? Date.parse(parsed.expires_at) : Date.now() + 50 * 60_000;
	cachedInstallationToken = {
		token: parsed.token,
		expiresAtMs: Number.isFinite(expiresAtMs) ? expiresAtMs : Date.now() + 50 * 60_000,
	};
	return { ok: true, token: parsed.token };
}

/**
 * An installation token valid for the next API call, minted only when there is no
 * live one cached. Failures are never cached, so fixing the app and retrying works
 * immediately instead of waiting out a cooldown.
 */
export async function getInstallationToken(): Promise<AppAuthResult> {
	const cached = cachedInstallationToken;
	if (cached && cached.expiresAtMs - INSTALLATION_TOKEN_REFRESH_MARGIN_MS > Date.now()) {
		return { ok: true, token: cached.token };
	}
	if (installationTokenPromise) return installationTokenPromise;

	installationTokenPromise = requestInstallationToken().finally(() => {
		installationTokenPromise = null;
	});
	return installationTokenPromise;
}

export function getIssueRepo(): { owner: string; repo: string } {
	return {
		owner: process.env.GITHUB_ISSUES_REPO_OWNER?.trim() || DEFAULT_REPO_OWNER,
		repo: process.env.GITHUB_ISSUES_REPO_NAME?.trim() || DEFAULT_REPO_NAME,
	};
}

export function getReportCooldownMs(): number {
	const raw = (process.env.FEEDBACK_COOLDOWN_MS ?? process.env.BUG_REPORT_COOLDOWN_MS)?.trim();
	if (!raw) return DEFAULT_COOLDOWN_MS;
	const parsed = Number(raw);
	// A malformed or negative value falls back rather than disabling the guard,
	// which would silently remove the only thing standing between the tracker and spam.
	return Number.isFinite(parsed) && parsed >= 0 ? parsed : DEFAULT_COOLDOWN_MS;
}

function issuesUrl(owner: string, repo: string): string {
	return `${GITHUB_API_URL}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/issues`;
}

/** Total issue-title budget. GitHub's own cap is 256. */
const MAX_TITLE_LENGTH = 120;

export function normalizeIssueTitle(raw: string): string {
	const collapsed = raw.replace(/\s+/g, " ").trim();
	// No source prefix: the `from-discord` label already records provenance, and a
	// prefix spends the title budget restating it.
	return collapsed.slice(0, MAX_TITLE_LENGTH).trim();
}

/**
 * One uploaded file, already resolved to the pieces the body needs.
 *
 * GitHub's issues API has no attachment field — `POST /repos/{owner}/{repo}/issues`
 * accepts only title, body, labels, assignees and milestone — so the file is first
 * copied into the tracker repository (see `bugAttachments.ts`) and `url` then
 * points there. When that copy could not be made, `url` is still the Discord CDN
 * link, which expires within about a day, and `archived` is false so the body can
 * say so.
 */
export type ReportAttachment = {
	url: string;
	filename: string;
	isImage: boolean;
	/** Bytes, when Discord or the download reported it. */
	size?: number;
	/** True once the file lives in the tracker repository; undefined when never attempted. */
	archived?: boolean;
	/** Set when the file was refused for being over the size cap. */
	tooLarge?: boolean;
};

/** A body link is only ever rendered when it points at HTTPS, so a crafted value
 * cannot smuggle a `javascript:` or `data:` link into a ticket staff read. */
const HTTPS_PREFIX = "https://";

/** Escapes the caption. An unescaped `[` or `]` would open a link inside the alt text. */
function escapeMarkdownLabel(value: string): string {
	return value.replace(/[\\[\]]/g, "\\$&");
}

function formatSize(bytes: number): string {
	if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/**
 * Images render inline; anything else (a video, a log, a save) stays a plain link.
 *
 * The destination is wrapped in angle brackets — the CommonMark form for a URL
 * that may contain parentheses. `encodeURIComponent` leaves `(` and `)` alone,
 * so without this a file named `a)b.png` closes the link early and GitHub
 * renders the whole thing as broken Markdown.
 */
function renderAttachment(attachment: ReportAttachment): string {
	const name = escapeMarkdownLabel(attachment.filename.trim() || "attachment");
	const url = `<${attachment.url}>`;
	const size = typeof attachment.size === "number" && attachment.size > 0 ? ` (${formatSize(attachment.size)})` : "";

	let note = "";
	if (attachment.archived === false) {
		note = attachment.tooLarge
			? " — over the 10 MB limit, so it was not saved; this Discord link expires within a day"
			: " — could not be saved; this Discord link expires within a day";
	}

	if (attachment.isImage) {
		const image = `![${name}](${url})`;
		return note ? `${image}\n_${name}${note.replace(/^ — /, ": ")}_` : image;
	}
	return `- [${name}](${url})${size}${note}`;
}

/**
 * Renders the issue body. Both free-text fields are fenced so a player cannot inject
 * `@everyone`/`@here` pings or tracking links into a ticket that staff read — the
 * tracker is private, but it is still a shared surface.
 */
export function buildIssueBody(input: {
	type: FeedbackType;
	reporterId: string;
	reporterUsername: string | null;
	description: string;
	steps: string;
	attachments?: ReportAttachment[];
}): string {
	const reporter = input.reporterUsername
		? input.reporterId
			? `${input.reporterUsername} (${input.reporterId})`
			: input.reporterUsername
		: input.reporterId || "Unknown";

	const steps = input.steps.trim() || "Not provided.";
	const attachments = (input.attachments ?? []).filter((attachment) =>
		attachment.url.startsWith(HTTPS_PREFIX),
	);

	return [
		`Type: ${input.type === "feature" ? "Feature" : "Bug"}`,
		`Reported by ${reporter}`,
		"",
		"## Description",
		"```",
		input.description.trim(),
		"```",
		"",
		input.type === "feature" ? "## Use case" : "## Steps to reproduce",
		"```",
		steps,
		"```",
		...(attachments.length > 0
			? ["", "## Attachments", ...attachments.map(renderAttachment), ""]
			: [""]),
	].join("\n");
}

type GitHubIssueResponse = {
	number?: number;
	html_url?: string;
	message?: string;
	errors?: Array<{ resource?: string; field?: string; code?: string; message?: string }>;
};

function gitHubFailureDetail(text: string, parsed: GitHubIssueResponse): string {
	if (!parsed.message) return text;
	const errors = (parsed.errors ?? [])
		.map((error) => [error.resource, error.field, error.code, error.message].filter(Boolean).join(" "))
		.filter(Boolean);
	return [parsed.message, ...errors].join(": ");
}

/** Maps an HTTP status onto the failure the command turns into a player-facing message. */
function reasonForStatus(status: number, body: string): IssueFailureReason {
	const lowered = body.toLowerCase();
	// GitHub answers a throttled request with 403, so the message decides which it was.
	if (lowered.includes("rate limit") || lowered.includes("abuse detection")) {
		return "rate-limited";
	}
	if (status === 401) return "unauthorized";
	if (status === 403) return "forbidden";
	if (status === 404) return "not-found";
	if (status === 422) return "invalid";
	return "unavailable";
}

async function postIssue(
	token: string,
	owner: string,
	repo: string,
	payload: { title: string; body: string; labels?: string[]; type?: string },
): Promise<CreateIssueResult> {
	const response = await fetch(issuesUrl(owner, repo), {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			Accept: "application/vnd.github+json",
			"X-GitHub-Api-Version": GITHUB_API_VERSION,
			"Content-Type": "application/json",
			"User-Agent": "dungeon-blitz-discord-bot",
		},
		signal: AbortSignal.timeout(GITHUB_REQUEST_TIMEOUT_MS),
		body: JSON.stringify(payload),
	});

	const text = await response.text();

	if (!response.ok) {
		let detail = text;
		try {
			const parsed = JSON.parse(text) as GitHubIssueResponse;
			if (parsed.message) detail = gitHubFailureDetail(text, parsed);
		} catch {
			// GitHub returned something that is not JSON; the raw text is the best detail.
		}
		return { ok: false, reason: reasonForStatus(response.status, detail), detail };
	}

	let parsed: GitHubIssueResponse;
	try {
		parsed = JSON.parse(text) as GitHubIssueResponse;
	} catch {
		return { ok: false, reason: "unavailable", detail: "GitHub returned a non-JSON response." };
	}
	if (typeof parsed.number !== "number") {
		return { ok: false, reason: "unavailable", detail: "GitHub returned no issue number." };
	}

	return { ok: true, number: parsed.number, url: parsed.html_url ?? "" };
}

/**
 * Files one issue as Bug or Feature metadata. An unknown label or a disabled
 * organization issue type makes GitHub reject the whole request with 422, so the
 * rejected metadata is dropped and the request retried — filing the player's
 * feedback matters more than the taxonomy, and the type is still in the body.
 */
export async function createFeedbackIssue(input: {
	type: FeedbackType;
	title: string;
	body: string;
}): Promise<CreateIssueResult> {
	const auth = await getInstallationToken();
	if (!auth.ok) return auth;

	const { owner, repo } = getIssueRepo();
	const issueType = input.type === "feature" ? "Feature" : "Bug";
	let omitLabel = false;
	let omitType = false;

	// At most one initial attempt plus two metadata-stripping retries. A 422 means
	// no issue was created, so retrying cannot duplicate player feedback.
	for (let attempt = 0; attempt < 3; attempt += 1) {
		let result: CreateIssueResult;
		try {
			result = await postIssue(auth.token, owner, repo, {
				title: input.title,
				body: input.body,
				...(omitLabel ? {} : { labels: [REPORT_LABEL] }),
				...(omitType ? {} : { type: issueType }),
			});
		} catch (error) {
			return { ok: false, reason: "unavailable", detail: errorMessage(error) };
		}

		if (result.ok || result.reason !== "invalid") return result;

		const detail = result.detail.toLowerCase();
		const labelRejected: boolean = !omitLabel && detail.includes("label");
		const typeRejected: boolean = !omitType && detail.includes("type");
		if (!labelRejected && !typeRejected) return result;

		omitLabel ||= labelRejected;
		omitType ||= typeRejected;
		logWarn("githubIssues", "GitHub rejected issue metadata; retrying without it", {
			repo: `${owner}/${repo}`,
			label: labelRejected ? REPORT_LABEL : undefined,
			type: typeRejected ? issueType : undefined,
			detail: result.detail,
		});
	}

	return {
		ok: false,
		reason: "invalid",
		detail: "GitHub repeatedly rejected the issue metadata.",
	};
}

/* ------------------------------------------------------------------
 * Per-player cooldown
 *
 * Every guild member can file, so the tracker needs a guard against a member
 * mashing the button. Failures here are logged and swallowed: a cooldown
 * store outage must degrade to "no cooldown", never to a broken command.
 * ------------------------------------------------------------------ */

/** A type alias rather than an `interface`: only aliases get the implicit index
 * signature `Collection<T>` requires, and an explicit `extends Document` would clash
 * with the `$push` operator's own field typing. */
type FeedbackReportEntry = {
	type?: FeedbackType;
	number: number;
	url: string;
	title: string;
	atMs: number;
};

type RawFeedbackDocument = {
	_id: string;
	lastReportAtMs?: number;
	reports?: FeedbackReportEntry[];
};


async function getClient(): Promise<MongoClient> {
	const uri = process.env.GAME_MONGODB_URI?.trim() || process.env.MONGODB_URI?.trim();
	if (!uri) throw new Error("GAME_MONGODB_URI or MONGODB_URI is required");
	return getWorkerMongoClient(uri, {
		ignoreUndefined: true,
		serverSelectionTimeoutMS: MONGO_SERVER_SELECTION_TIMEOUT_MS,
		connectTimeoutMS: MONGO_SERVER_SELECTION_TIMEOUT_MS,
	});
}

async function getReportsCollection(): Promise<Collection<RawFeedbackDocument>> {
	const client = await getClient();
	return client
		.db(process.env.PROFILE_MONGODB_DB_NAME?.trim() || "minidb")
		// Kept under the original name so existing cooldowns and report history carry over.
		.collection<RawFeedbackDocument>("bugReports");
}

/**
 * Milliseconds left before this player may file again, or 0 when they may.
 * A store failure returns 0: reporting is more valuable than the guard.
 */
export async function getReportCooldownRemainingMs(discordId: string): Promise<number> {
	const normalized = discordId.trim();
	if (!normalized) return 0;

	try {
		const reports = await getReportsCollection();
		const document = await reports.findOne(
			{ _id: normalized },
			{
				projection: { lastReportAtMs: 1 },
				timeoutMS: MONGO_OPERATION_TIMEOUT_MS,
			},
		);
		const lastReportAtMs = Number(document?.lastReportAtMs ?? 0);
		if (!Number.isFinite(lastReportAtMs) || lastReportAtMs <= 0) return 0;

		const elapsed = Date.now() - lastReportAtMs;
		const remaining = getReportCooldownMs() - elapsed;
		return remaining > 0 ? remaining : 0;
	} catch (error) {
		logError("githubIssues", "Cooldown lookup failed; allowing the report", {
			discordId: normalized,
			error: errorMessage(error),
		});
		return 0;
	}
}

/** Stamps the cooldown and keeps a short history of what this player filed. */
export async function recordFeedback(
	discordId: string,
	report: { type: FeedbackType; number: number; url: string; title: string },
): Promise<void> {
	const normalized = discordId.trim();
	if (!normalized) return;

	const atMs = Date.now();
	try {
		const reports = await getReportsCollection();
		await reports.updateOne(
			{ _id: normalized },
			{
				$set: { lastReportAtMs: atMs },
				$push: {
					reports: { $each: [{ ...report, atMs }], $slice: -REPORT_HISTORY_LIMIT },
				},
			},
			{ upsert: true, timeoutMS: MONGO_OPERATION_TIMEOUT_MS },
		);
	} catch (error) {
		// The issue is already filed, so a bookkeeping failure is not worth surfacing
		// to the player; it only means their next report is not rate-limited.
		logError("githubIssues", "Failed to record feedback", {
			discordId: normalized,
			error: errorMessage(error),
		});
	}
}
