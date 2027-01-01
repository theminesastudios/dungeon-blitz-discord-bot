import { createHash } from "node:crypto";
import { MiniDatabase } from "mini-interactions/database";

/**
 * Donation history behind a player's Royal Sigils: every GitHub Sponsors payment (monthly and
 * one-time) and every Patreon charge, plus when a sponsorship started, was cancelled or came back.
 * $1 paid is 100 Royal Sigils, so the totals here are in cents and one cent is one sigil.
 */

export type SponsorSource = "github" | "patreon";

export type SponsorEventKind =
	| "subscribed"
	| "resubscribed"
	| "cancelled"
	| "tier-change"
	| "one-time"
	| "payment"
	| "prorated-upgrade"
	| "refund"
	/** What GitHub says the sponsor has paid in total, beyond what the activity log accounts for. */
	| "paid-total-top-up";

export type SponsorEvent = {
	atMs: number;
	source: SponsorSource;
	kind: SponsorEventKind;
	/** What the event paid (negative for a refund); 0 for an event that moved no money. */
	cents: number;
	tierName?: string | null;
};

export type SponsorHistory = {
	events: SponsorEvent[];
	totalCents: number;
	active: boolean;
	fetchedAtMs: number;
};

/* ------------------------------------------------------------------
 * GitHub Sponsors
 * ------------------------------------------------------------------ */

export type GithubSponsorActivity = {
	action: string;
	timestamp: string;
	sponsorLogin: string;
	sponsorableLogin?: string;
	tier: { monthlyPriceInCents: number; isOneTime: boolean; name: string | null } | null;
};

function daysInMonth(year: number, month: number): number {
	return new Date(Date.UTC(year, month + 1, 0)).getUTCDate();
}

function monthlyChargeAt(startMs: number, month: number): number {
	const start = new Date(startMs);
	return Date.UTC(
		start.getUTCFullYear(),
		start.getUTCMonth() + month,
		Math.min(start.getUTCDate(), daysInMonth(start.getUTCFullYear(), start.getUTCMonth() + month)),
		start.getUTCHours(),
		start.getUTCMinutes(),
		start.getUTCSeconds(),
		start.getUTCMilliseconds(),
	);
}

type RunningGithubSponsorship = {
	startMs: number;
	cycleStartMs: number;
	nextChargeMs: number;
	nextMonthIndex: number;
	cents: number;
	tierName: string | null;
};

/**
 * Rebuilds a sponsor's payments from their GitHub Sponsors activity. GitHub has no payment
 * ledger, so a monthly sponsorship is charged on its start day and every month after it until
 * it is cancelled. An upgrade is effective immediately and is credited as the prorated tier
 * difference until the next modeled billing date; a downgrade moves no money and only lowers
 * later renewal projections. A one-time sponsorship is one payment. A one-time sponsor who
 * switches to a monthly tier keeps the same sponsorship, so GitHub can log it as a tier change and
 * not as a new sponsorship; that tier change starts the monthly sponsorship, and its prorated first
 * charge is left to GitHub's paid total.
 */
export function githubEventsFromActivities(
	activities: GithubSponsorActivity[],
	nowMs: number,
): SponsorEvent[] {
	const recipientKey = (activity: GithubSponsorActivity) => activity.sponsorableLogin?.trim().toLowerCase() || "legacy";
	if (new Set(activities.map(recipientKey)).size > 1) {
		const byRecipient = new Map<string, GithubSponsorActivity[]>();
		for (const activity of activities) {
			const key = recipientKey(activity);
			byRecipient.set(key, [...(byRecipient.get(key) ?? []), activity]);
		}
		return [...byRecipient.values()]
			.flatMap((recipientActivities) => githubEventsFromActivities(recipientActivities, nowMs))
			.sort((a, b) => a.atMs - b.atMs);
	}

	const sorted = [...activities]
		.map((activity) => ({ ...activity, atMs: Date.parse(activity.timestamp) }))
		.filter((activity) => Number.isFinite(activity.atMs))
		.sort((a, b) => a.atMs - b.atMs);

	const events: SponsorEvent[] = [];
	// Assigned inside startMonthly too, so the type is widened for the checks after it.
	let running = null as RunningGithubSponsorship | null;
	let everSubscribed = false;

	const flushDueCharges = (endMs: number) => {
		if (!running) return;
		while (running.nextChargeMs < endMs) {
			events.push({
				atMs: running.nextChargeMs,
				source: "github",
				kind: "payment",
				cents: running.cents,
				tierName: running.tierName,
			});
			running.cycleStartMs = running.nextChargeMs;
			running.nextMonthIndex += 1;
			running.nextChargeMs = monthlyChargeAt(running.startMs, running.nextMonthIndex);
		}
	};

	const close = (endMs: number) => {
		flushDueCharges(endMs);
		running = null;
	};

	/** `firstChargeCents` is what the start is credited; later renewals are priced at `cents`. */
	const startMonthly = (atMs: number, cents: number, tierName: string | null, firstChargeCents = cents) => {
		close(atMs);
		events.push({
			atMs,
			source: "github",
			kind: everSubscribed ? "resubscribed" : "subscribed",
			cents: 0,
			tierName,
		});
		if (firstChargeCents > 0) {
			events.push({ atMs, source: "github", kind: "payment", cents: firstChargeCents, tierName });
		}
		everSubscribed = true;
		running = {
			startMs: atMs,
			cycleStartMs: atMs,
			nextChargeMs: monthlyChargeAt(atMs, 1),
			nextMonthIndex: 1,
			cents,
			tierName,
		};
	};

	for (const activity of sorted) {
		const tier = activity.tier;
		const tierName = tier?.name ?? null;
		const cents = Math.max(0, Math.round(tier?.monthlyPriceInCents ?? 0));
		switch (activity.action) {
			case "NEW_SPONSORSHIP":
				if (tier?.isOneTime) {
					events.push({ atMs: activity.atMs, source: "github", kind: "one-time", cents, tierName });
					break;
				}
				startMonthly(activity.atMs, cents, tierName);
				break;
			case "CANCELLED_SPONSORSHIP":
				if (tier?.isOneTime) break;
				close(activity.atMs);
				events.push({ atMs: activity.atMs, source: "github", kind: "cancelled", cents: 0, tierName });
				break;
			case "TIER_CHANGE":
				if (!tier || tier.isOneTime) break;
				if (!running) {
					// From a one-time tier to a monthly one: the monthly sponsorship starts here. GitHub
					// charges a personal sponsor only the prorated part of this first month, up to their
					// own billing date, which the log does not give. So the first charge is not assumed;
					// GitHub's paid total (`withGithubPaidTotal`) credits what was really charged.
					startMonthly(activity.atMs, cents, tierName, 0);
					break;
				}
				flushDueCharges(activity.atMs);
				if (!running) break;
				events.push({ atMs: activity.atMs, source: "github", kind: "tier-change", cents: 0, tierName });
				if (cents > running.cents) {
					const cycleMs = running.nextChargeMs - running.cycleStartMs;
					const remainingMs = running.nextChargeMs - activity.atMs;
					const proratedCents = cycleMs > 0 && remainingMs > 0
						? Math.round(((cents - running.cents) * remainingMs) / cycleMs)
						: 0;
					if (proratedCents > 0) {
						events.push({ atMs: activity.atMs, source: "github", kind: "prorated-upgrade", cents: proratedCents, tierName });
					}
				}
				running.cents = cents;
				running.tierName = tierName;
				break;
			case "REFUND":
				events.push({ atMs: activity.atMs, source: "github", kind: "refund", cents: -cents, tierName });
				break;
		}
	}
	close(nowMs + 1);
	return events.filter((event) => event.atMs <= nowMs);
}

/**
 * The activity log only lets us model GitHub's charges: GitHub bills on the sponsor's own account
 * billing date and charges upgrades by its own proration, so the model can fall short of what the
 * sponsor really paid. GitHub's per-sponsor lifetime total is the real amount, so when it is higher
 * the difference is credited as one top-up. It never lowers the modeled total, because modeled
 * credit may already have been spent on packs.
 *
 * Refunds in the log are taken off GitHub's total before comparing: the totals are read apart from
 * the log and may predate a refund, and GitHub does not say whether they net refunds out. So a
 * refund can never be credited back; at worst a refunded sponsor's top-up is smaller than it could be.
 */
export function withGithubPaidTotal(events: SponsorEvent[], paidCents: number | null, atMs: number): SponsorEvent[] {
	if (paidCents === null || !Number.isFinite(paidCents)) return events;
	const github = events.filter((event) => event.source === "github");
	const modeledCents = github.reduce((sum, event) => sum + event.cents, 0);
	const refundedCents = github.filter((event) => event.kind === "refund").reduce((sum, event) => sum + Math.abs(event.cents), 0);
	const missingCents = Math.round(paidCents) - refundedCents - modeledCents;
	if (missingCents <= 0) return events;
	return [...events, { atMs, source: "github", kind: "paid-total-top-up", cents: missingCents, tierName: null }];
}

/**
 * Fallback for when GitHub's sponsor activity log cannot be read: the sponsorship itself still
 * says what an active sponsor pays and since when. Only an active sponsorship is estimated, since
 * a cancelled one has no end date to stop counting at. Tier changes are not replayed, so the
 * estimate prices every month at the current tier.
 */
export function estimatedSponsorshipHistory(
	sponsorship: {
		isActive: boolean;
		isOneTimePayment: boolean;
		estimatedTotalInCents: number | null;
		totalEstimateStartsAt: string;
		tierName: string | null;
	},
	nowMs: number,
): SponsorHistory | null {
	if (!sponsorship.isActive || sponsorship.estimatedTotalInCents === null) return null;
	if (sponsorship.estimatedTotalInCents <= 0) return null;
	const atMs = Date.parse(sponsorship.totalEstimateStartsAt);
	if (!Number.isFinite(atMs)) return null;
	const total: SponsorEvent = {
		atMs,
		source: "github",
		kind: sponsorship.isOneTimePayment ? "one-time" : "payment",
		cents: Math.round(sponsorship.estimatedTotalInCents),
		tierName: sponsorship.tierName,
	};
	// A monthly sponsor also gets a subscription event, which is what marks the history active.
	const events: SponsorEvent[] = sponsorship.isOneTimePayment
		? [total]
		: [{ atMs, source: "github", kind: "subscribed", cents: 0, tierName: sponsorship.tierName }, total];
	return buildSponsorHistory(events, nowMs);
}

/* ------------------------------------------------------------------
 * Patreon
 * ------------------------------------------------------------------ */

export type PatreonPledgeEvent = {
	type: string;
	date: string;
	amountCents: number;
	paymentStatus: string | null;
	tierTitle: string | null;
};

export function patreonEventsFromPledges(pledges: PatreonPledgeEvent[]): SponsorEvent[] {
	const sorted = [...pledges]
		.map((pledge) => ({ ...pledge, atMs: Date.parse(pledge.date) }))
		.filter((pledge) => Number.isFinite(pledge.atMs))
		.sort((a, b) => a.atMs - b.atMs);
	const events: SponsorEvent[] = [];
	let everSubscribed = false;
	for (const pledge of sorted) {
		const base = { atMs: pledge.atMs, source: "patreon" as const, tierName: pledge.tierTitle };
		const cents = Math.max(0, Math.round(pledge.amountCents));
		switch (pledge.type) {
			case "pledge_start":
				events.push({ ...base, kind: everSubscribed ? "resubscribed" : "subscribed", cents: 0 });
				everSubscribed = true;
				break;
			case "pledge_delete":
				events.push({ ...base, kind: "cancelled", cents: 0 });
				break;
			case "pledge_upgrade":
			case "pledge_downgrade":
				events.push({ ...base, kind: "tier-change", cents: 0 });
				break;
			case "subscription":
				if (pledge.paymentStatus?.toLowerCase() === "paid") {
					events.push({ ...base, kind: "payment", cents });
				}
				break;
		}
	}
	return events;
}

/* ------------------------------------------------------------------
 * Combining and formatting
 * ------------------------------------------------------------------ */

export function buildSponsorHistory(events: SponsorEvent[], nowMs: number): SponsorHistory {
	const sorted = [...events].sort((a, b) => a.atMs - b.atMs);
	const totalCents = Math.max(0, sorted.reduce((sum, event) => sum + event.cents, 0));
	const active = (["github", "patreon"] as const).some((source) => {
		const last = sorted.filter((event) => event.source === source && event.kind !== "payment" && event.kind !== "prorated-upgrade" && event.kind !== "refund" && event.kind !== "one-time" && event.kind !== "paid-total-top-up").at(-1);
		return last !== undefined && last.kind !== "cancelled";
	});
	return { events: sorted, totalCents, active, fetchedAtMs: nowMs };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const SOURCE_LABEL: Record<SponsorSource, string> = { github: "GitHub", patreon: "Patreon" };

function dollars(cents: number): string {
	return `$${(Math.abs(cents) / 100).toFixed(2).replace(/\.00$/, "")}`;
}

function sigils(cents: number): string {
	return `${Math.abs(cents).toLocaleString("en-US")} Royal Sigils`;
}

function eventLine(event: SponsorEvent): string {
	const source = SOURCE_LABEL[event.source];
	const tier = event.tierName ? ` (${event.tierName})` : "";
	const day = new Date(event.atMs).getUTCDate();
	switch (event.kind) {
		case "subscribed":
			return `- ${day}: subscribed on ${source}${tier}`;
		case "resubscribed":
			return `- ${day}: subscribed again on ${source}${tier}`;
		case "cancelled":
			return `- ${day}: cancelled on ${source}`;
		case "tier-change":
			return `- ${day}: changed tier on ${source}${tier}`;
		case "one-time":
			return `- ${day}: one-time ${dollars(event.cents)} on ${source} · +${sigils(event.cents)}`;
		case "payment":
			return `- ${day}: monthly ${dollars(event.cents)} on ${source} · +${sigils(event.cents)}`;
		case "prorated-upgrade":
			return `- ${day}: prorated upgrade ${dollars(event.cents)} on ${source} · +${sigils(event.cents)}`;
		case "refund":
			return `- ${day}: refund ${dollars(event.cents)} on ${source} · −${sigils(event.cents)}`;
		case "paid-total-top-up":
			return `- ${day}: ${dollars(event.cents)} more paid on ${source} than its activity log shows · +${sigils(event.cents)}`;
	}
}

/** The history grouped by month, newest first, as markdown lines. `maxMonths` keeps it inside a message. */
export function formatSponsorHistory(history: SponsorHistory, maxMonths = 12): string[] {
	if (history.events.length === 0) return ["No donations found."];
	const months = new Map<string, SponsorEvent[]>();
	for (const event of history.events) {
		const date = new Date(event.atMs);
		const key = `${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
		months.set(key, [...(months.get(key) ?? []), event]);
	}
	const entries = [...months.entries()].reverse();
	const lines: string[] = [];
	for (const [month, events] of entries.slice(0, maxMonths)) {
		lines.push(`**${month}**`, ...events.map(eventLine));
	}
	if (entries.length > maxMonths) lines.push(`-# ${entries.length - maxMonths} older months not shown`);
	return lines;
}

/* ------------------------------------------------------------------
 * Fetching
 * ------------------------------------------------------------------ */

const GITHUB_GRAPHQL_URL = "https://api.github.com/graphql";
const DEFAULT_CACHE_TTL_MS = 30 * 60 * 1000;
const FETCH_TIMEOUT_MS = 8_000;


function sponsorCacheTtlMs(): number {
	const configured = Number(process.env.SPONSOR_HISTORY_CACHE_TTL_MS ?? "");
	return Number.isFinite(configured) && configured >= 60_000 ? Math.round(configured) : DEFAULT_CACHE_TTL_MS;
}

type SponsorSourceSnapshot<T> = { fetchedAtMs: number; entries: T[]; refreshAttemptedAtMs?: number };
type SponsorSourceResult<T> = { entries: T[]; fetchedAtMs: number; stale: boolean };

let sponsorSnapshotDb: MiniDatabase | null | undefined;

function getSponsorSnapshotDb(): MiniDatabase | null {
	if (sponsorSnapshotDb !== undefined) return sponsorSnapshotDb;
	try {
		sponsorSnapshotDb = MiniDatabase.fromEnv();
	} catch {
		sponsorSnapshotDb = null;
	}
	return sponsorSnapshotDb;
}

function readSnapshot<T>(value: unknown, valid: (entry: unknown) => entry is T): SponsorSourceSnapshot<T> | null {
	if (!value || typeof value !== "object") return null;
	const record = value as Record<string, unknown>;
	const fetchedAtMs = Number(record.fetchedAtMs);
	if (!Number.isFinite(fetchedAtMs) || !Array.isArray(record.entries)) return null;
	if (!record.entries.every(valid)) return null;
	return { fetchedAtMs, entries: record.entries };
}

async function loadPersistedSnapshot<T>(key: string, valid: (entry: unknown) => entry is T): Promise<SponsorSourceSnapshot<T> | null> {
	const db = getSponsorSnapshotDb();
	if (!db) return null;
	return readSnapshot(await db.get(key).catch(() => null), valid);
}

async function savePersistedSnapshot<T>(key: string, entries: T[]): Promise<boolean> {
	const db = getSponsorSnapshotDb();
	if (!db) return false;
	return db.set(key, { fetchedAtMs: Date.now(), entries }).catch(() => false);
}

function snapshotConfigHash(value: string): string {
	return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function githubSnapshotKey(): string {
	return `system:sponsor-history:github-activities:${snapshotConfigHash(githubTargets().join(","))}`;
}

function githubPaidTotalsSnapshotKey(): string {
	return `system:sponsor-history:github-paid-totals:${snapshotConfigHash(githubTargets().join(","))}`;
}

function patreonSnapshotKey(): string {
	const campaign = process.env.PATREON_CAMPAIGN_ID?.trim() ?? "";
	return `system:sponsor-history:patreon-members:${snapshotConfigHash(campaign)}`;
}

async function loadRefreshAttempt(key: string): Promise<number> {
	const db = getSponsorSnapshotDb();
	if (!db) return 0;
	const value = await db.get(`${key}:refresh-attempt`).catch(() => null);
	const atMs = Number((value as { atMs?: unknown } | null)?.atMs);
	return Number.isFinite(atMs) ? atMs : 0;
}

async function markRefreshAttempt(key: string): Promise<void> {
	const db = getSponsorSnapshotDb();
	if (!db) return;
	await db.set(`${key}:refresh-attempt`, { atMs: Date.now() }).catch(() => false);
}

function fresh<T>(snapshot: SponsorSourceSnapshot<T> | null): snapshot is SponsorSourceSnapshot<T> {
	return snapshot !== null && Date.now() - snapshot.fetchedAtMs < sponsorCacheTtlMs();
}

/**
 * Reads a shared sponsor-source snapshot and refreshes it at most once per TTL.
 * Serverless instances do not share memory, so the authoritative cache is MiniDB;
 * a failed refresh falls back to the last good snapshot rather than zeroing balances.
 */
async function cachedSponsorSource<T>(input: {
	key: string;
	memory: SponsorSourceSnapshot<T> | null;
	valid: (entry: unknown) => entry is T;
	fetchFresh: () => Promise<T[]>;
	setMemory: (snapshot: SponsorSourceSnapshot<T>) => void;
}): Promise<SponsorSourceResult<T>> {
	if (fresh(input.memory)) return { entries: input.memory.entries, fetchedAtMs: input.memory.fetchedAtMs, stale: false };
	const persisted = await loadPersistedSnapshot(input.key, input.valid);
	if (fresh(persisted)) {
		input.setMemory(persisted);
		return { entries: persisted.entries, fetchedAtMs: persisted.fetchedAtMs, stale: false };
	}

	// A failed upstream read must not restart the fan-out on every shop click. The
	// persisted attempt is best-effort (not a lock), but it stops sequential retries
	// and the common serverless burst once the first instance has written it.
	const lastAttemptAtMs = await loadRefreshAttempt(input.key);
	if (persisted && Date.now() - lastAttemptAtMs < sponsorCacheTtlMs()) {
		input.setMemory(persisted);
		return { entries: (persisted as SponsorSourceSnapshot<T>).entries, fetchedAtMs: (persisted as SponsorSourceSnapshot<T>).fetchedAtMs, stale: true };
	}
	await markRefreshAttempt(input.key);

	try {
		const entries = await input.fetchFresh();
		const snapshot = { fetchedAtMs: Date.now(), entries };
		input.setMemory(snapshot);
		const stored = await savePersistedSnapshot(input.key, entries);
		if (!stored) console.warn(`[sponsorHistory] ${input.key} refreshed but could not be stored in the shared snapshot.`);
		return { entries, fetchedAtMs: snapshot.fetchedAtMs, stale: false };
	} catch (error) {
		if (persisted) {
			console.warn(`[sponsorHistory] ${input.key} refresh failed; using the last good snapshot:`, error);
			input.setMemory(persisted);
			return { entries: (persisted as SponsorSourceSnapshot<T>).entries, fetchedAtMs: (persisted as SponsorSourceSnapshot<T>).fetchedAtMs, stale: true };
		}
		throw error;
	}
}

function isGithubActivity(value: unknown): value is GithubSponsorActivity {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return typeof record.action === "string" && typeof record.timestamp === "string" && typeof record.sponsorLogin === "string";
}

/** What one sponsor has paid one sponsored account in total, as GitHub counts it. */
export type GithubPaidTotal = { sponsorLogin: string; sponsorableLogin: string; amountInCents: number };

function isGithubPaidTotal(value: unknown): value is GithubPaidTotal {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return typeof record.sponsorLogin === "string" && typeof record.sponsorableLogin === "string" && typeof record.amountInCents === "number";
}

function isPatreonMember(value: unknown): value is PatreonMember {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (typeof record.discordId === "string" || record.discordId === null) && Array.isArray(record.pledges);
}

function githubTargets(): string[] {
	const raw = process.env.GITHUB_SPONSOR_TARGETS?.trim();
	return raw ? raw.split(",").map((value) => value.trim()).filter(Boolean) : ["theminesastudios"];
}

let githubCache: SponsorSourceSnapshot<GithubSponsorActivity> | null = null;

/** Every sponsor activity of the sponsored accounts, newest page first. Needs a token of the sponsored account. */
async function fetchAllGithubActivities(): Promise<SponsorSourceResult<GithubSponsorActivity>> {
	return cachedSponsorSource({
		key: githubSnapshotKey(),
		memory: githubCache,
		valid: isGithubActivity,
		setMemory: (snapshot) => { githubCache = snapshot; },
		fetchFresh: fetchAllGithubActivitiesLive,
	});
}

/** The live GitHub read behind the shared snapshot. */
async function fetchAllGithubActivitiesLive(): Promise<GithubSponsorActivity[]> {
	const token = process.env.GITHUB_TOKEN?.trim();
	if (!token) throw new Error("GITHUB_TOKEN is not set");
	const query = `
		query SponsorActivities($login: String!, $cursor: String) {
			repositoryOwner(login: $login) {
				... on Sponsorable {
					sponsorsActivities(first: 100, after: $cursor, period: ALL, includePrivate: true) {
						pageInfo { hasNextPage endCursor }
						nodes {
							action
							timestamp
							sponsor { ... on User { login } ... on Organization { login } }
							sponsorsTier { monthlyPriceInCents isOneTime name }
						}
					}
				}
			}
		}
	`;
	const activities: GithubSponsorActivity[] = [];
	for (const login of githubTargets()) {
		let cursor: string | null = null;
		for (let page = 0; page < 50; page += 1) {
			const response = await fetch(GITHUB_GRAPHQL_URL, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					"User-Agent": "dungeon-blitz-discord-bot",
				},
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
				body: JSON.stringify({ query, variables: { login, cursor } }),
			});
			if (!response.ok) throw new Error(`GitHub sponsor activity request failed (${response.status})`);
			const payload = (await response.json()) as {
				data?: {
					repositoryOwner?: {
						sponsorsActivities?: {
							pageInfo: { hasNextPage: boolean; endCursor: string | null };
							// GitHub can return null entries in `nodes`; they are skipped below.
							nodes: Array<{
								action: string;
								timestamp: string;
								sponsor: { login?: string } | null;
								sponsorsTier: { monthlyPriceInCents: number; isOneTime: boolean; name: string | null } | null;
							} | null>;
						};
					} | null;
				};
				errors?: Array<{ message: string }>;
			};
			if (payload.errors?.length) throw new Error(payload.errors.map((error) => error.message).join(", "));
			const connection = payload.data?.repositoryOwner?.sponsorsActivities;
			for (const node of connection?.nodes ?? []) {
				if (!node?.sponsor?.login) continue;
				activities.push({
					action: node.action,
					timestamp: node.timestamp,
					sponsorLogin: node.sponsor.login.toLowerCase(),
					sponsorableLogin: login.toLowerCase(),
					tier: node.sponsorsTier,
				});
			}
			if (!connection?.pageInfo.hasNextPage || !connection.pageInfo.endCursor) break;
			cursor = connection.pageInfo.endCursor;
		}
	}
	return activities;
}

let githubPaidTotalsCache: SponsorSourceSnapshot<GithubPaidTotal> | null = null;

/** What each sponsor has paid the sponsored accounts in total, shared like the activity log. */
async function fetchGithubPaidTotals(): Promise<SponsorSourceResult<GithubPaidTotal>> {
	return cachedSponsorSource({
		key: githubPaidTotalsSnapshotKey(),
		memory: githubPaidTotalsCache,
		valid: isGithubPaidTotal,
		setMemory: (snapshot) => { githubPaidTotalsCache = snapshot; },
		fetchFresh: fetchGithubPaidTotalsLive,
	});
}

/** The live read of GitHub's per-sponsor lifetime totals. Needs a token of the sponsored account. */
async function fetchGithubPaidTotalsLive(): Promise<GithubPaidTotal[]> {
	const token = process.env.GITHUB_TOKEN?.trim();
	if (!token) throw new Error("GITHUB_TOKEN is not set");
	const query = `
		query SponsorPaidTotals($login: String!, $cursor: String) {
			repositoryOwner(login: $login) {
				... on Sponsorable {
					lifetimeReceivedSponsorshipValues(first: 100, after: $cursor) {
						pageInfo { hasNextPage endCursor }
						nodes {
							amountInCents
							sponsor { ... on User { login } ... on Organization { login } }
						}
					}
				}
			}
		}
	`;
	const totals: GithubPaidTotal[] = [];
	for (const login of githubTargets()) {
		let cursor: string | null = null;
		for (let page = 0; page < 50; page += 1) {
			const response = await fetch(GITHUB_GRAPHQL_URL, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
					"User-Agent": "dungeon-blitz-discord-bot",
				},
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
				body: JSON.stringify({ query, variables: { login, cursor } }),
			});
			if (!response.ok) throw new Error(`GitHub sponsor totals request failed (${response.status})`);
			const payload = (await response.json()) as {
				data?: {
					repositoryOwner?: {
						lifetimeReceivedSponsorshipValues?: {
							pageInfo: { hasNextPage: boolean; endCursor: string | null };
							nodes: Array<{ amountInCents: number; sponsor: { login?: string } | null } | null>;
						};
					} | null;
				};
				errors?: Array<{ message: string }>;
			};
			if (payload.errors?.length) throw new Error(payload.errors.map((error) => error.message).join(", "));
			const connection = payload.data?.repositoryOwner?.lifetimeReceivedSponsorshipValues;
			for (const node of connection?.nodes ?? []) {
				if (!node?.sponsor?.login || !Number.isFinite(node.amountInCents)) continue;
				totals.push({
					sponsorLogin: node.sponsor.login.toLowerCase(),
					sponsorableLogin: login.toLowerCase(),
					amountInCents: Math.round(node.amountInCents),
				});
			}
			if (!connection?.pageInfo.hasNextPage || !connection.pageInfo.endCursor) break;
			cursor = connection.pageInfo.endCursor;
		}
	}
	return totals;
}

/**
 * Forces both shared sponsor-source snapshots forward. The scheduled sync uses this so
 * `/packs` reads fresh data without every serverless instance fanning out to GitHub/Patreon.
 */
export async function refreshSponsorHistoryCaches(): Promise<{
	githubActivities: number;
	githubPaidTotals: number;
	patreonMembers: number;
	errors: string[];
}> {
	const errors: string[] = [];
	const refreshGithub = async (): Promise<number> => {
		try {
			const entries = await fetchAllGithubActivitiesLive();
			githubCache = { fetchedAtMs: Date.now(), entries };
			if (!(await savePersistedSnapshot(githubSnapshotKey(), entries))) {
				throw new Error("shared snapshot storage failed");
			}
			return entries.length;
		} catch (error) {
			errors.push(`GitHub: ${error instanceof Error ? error.message : String(error)}`);
			return 0;
		}
	};
	const refreshPatreon = async (): Promise<number> => {
		if (!isPatreonConfigured()) return 0;
		try {
			const entries = await fetchPatreonMembersLive();
			patreonCache = { fetchedAtMs: Date.now(), entries };
			if (!(await savePersistedSnapshot(patreonSnapshotKey(), entries))) {
				throw new Error("shared snapshot storage failed");
			}
			return entries.length;
		} catch (error) {
			errors.push(`Patreon: ${error instanceof Error ? error.message : String(error)}`);
			return 0;
		}
	};
	const refreshGithubPaidTotals = async (): Promise<number> => {
		try {
			const entries = await fetchGithubPaidTotalsLive();
			githubPaidTotalsCache = { fetchedAtMs: Date.now(), entries };
			if (!(await savePersistedSnapshot(githubPaidTotalsSnapshotKey(), entries))) {
				throw new Error("shared snapshot storage failed");
			}
			return entries.length;
		} catch (error) {
			errors.push(`GitHub paid totals: ${error instanceof Error ? error.message : String(error)}`);
			return 0;
		}
	};
	const [githubActivities, githubPaidTotals, patreonMembers] = await Promise.all([
		refreshGithub(),
		refreshGithubPaidTotals(),
		refreshPatreon(),
	]);
	return { githubActivities, githubPaidTotals, patreonMembers, errors };
}

export async function fetchGithubSponsorEvents(githubUsername: string, nowMs = Date.now()): Promise<SponsorEvent[]> {
	const login = githubUsername.trim().toLowerCase();
	const [source, paidTotals] = await Promise.all([
		fetchAllGithubActivities(),
		// The lifetime totals only ever add credit, so when they cannot be read the modeled
		// history stands on its own, as it did before they were read.
		fetchGithubPaidTotals().catch((error) => {
			console.warn("[sponsorHistory] GitHub paid totals unavailable:", error);
			return null;
		}),
	]);
	const activities = source.entries.filter((activity) => activity.sponsorLogin === login);
	// Monthly renewals are projected from the activity log, so a stale fallback may only
	// project through the moment that log was read; extending it to today would invent
	// payments GitHub never confirmed.
	const atMs = Math.min(nowMs, source.fetchedAtMs);
	const events = githubEventsFromActivities(activities, atMs);
	const paidCents = paidTotals
		? paidTotals.entries.filter((total) => total.sponsorLogin === login).reduce((sum, total) => sum + total.amountInCents, 0)
		: null;
	return withGithubPaidTotal(events, paidCents, atMs);
}

type PatreonMember = { discordId: string | null; pledges: PatreonPledgeEvent[] };
let patreonCache: SponsorSourceSnapshot<PatreonMember> | null = null;

export function isPatreonConfigured(): boolean {
	return Boolean(process.env.PATREON_ACCESS_TOKEN?.trim() && process.env.PATREON_CAMPAIGN_ID?.trim());
}

/** Every member of the campaign with their Discord id (from Patreon's Discord connection) and pledge history. */
async function fetchPatreonMembers(): Promise<SponsorSourceResult<PatreonMember>> {
	return cachedSponsorSource({
		key: patreonSnapshotKey(),
		memory: patreonCache,
		valid: isPatreonMember,
		setMemory: (snapshot) => { patreonCache = snapshot; },
		fetchFresh: fetchPatreonMembersLive,
	});
}

/** The live Patreon read behind the shared snapshot. */
async function fetchPatreonMembersLive(): Promise<PatreonMember[]> {
	const token = process.env.PATREON_ACCESS_TOKEN!.trim();
	const campaign = process.env.PATREON_CAMPAIGN_ID!.trim();
	const params = new URLSearchParams({
		include: "user,pledge_history",
		"fields[member]": "patron_status",
		"fields[user]": "social_connections",
		"fields[pledge-event]": "amount_cents,date,payment_status,tier_title,type",
		"page[count]": "500",
	});
	let url: string | null = `https://www.patreon.com/api/oauth2/v2/campaigns/${encodeURIComponent(campaign)}/members?${params}`;
	const members: PatreonMember[] = [];
	for (let page = 0; url && page < 50; page += 1) {
		const response = await fetch(url, {
			headers: {
				Authorization: `Bearer ${token}`,
				"User-Agent": "dungeon-blitz-discord-bot",
			},
			signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
		});
		if (!response.ok) throw new Error(`Patreon members request failed (${response.status})`);
		type Ref = { id: string; type: string };
		const payload = (await response.json()) as {
			data: Array<{ relationships?: { user?: { data?: Ref | null }; pledge_history?: { data?: Ref[] } } }>;
			included?: Array<{ id: string; type: string; attributes?: Record<string, unknown> }>;
			links?: { next?: string };
		};
		const included = new Map((payload.included ?? []).map((item) => [`${item.type}:${item.id}`, item.attributes ?? {}]));
		for (const member of payload.data ?? []) {
			const userRef = member.relationships?.user?.data;
			const user = userRef ? included.get(`user:${userRef.id}`) : undefined;
			const connections = user?.social_connections as { discord?: { user_id?: string } | null } | undefined;
			const pledges = (member.relationships?.pledge_history?.data ?? []).map((ref) => {
				const attributes = included.get(`pledge-event:${ref.id}`) ?? {};
				return {
					type: String(attributes.type ?? ""),
					date: String(attributes.date ?? ""),
					amountCents: Number(attributes.amount_cents ?? 0),
					paymentStatus: attributes.payment_status ? String(attributes.payment_status) : null,
					tierTitle: attributes.tier_title ? String(attributes.tier_title) : null,
				};
			});
			members.push({ discordId: connections?.discord?.user_id ?? null, pledges });
		}
		url = payload.links?.next ?? null;
	}
	return members;
}

export async function fetchPatreonEvents(discordId: string): Promise<SponsorEvent[]> {
	if (!isPatreonConfigured()) return [];
	const member = (await fetchPatreonMembers()).entries.find((entry) => entry.discordId === discordId.trim());
	return member ? patreonEventsFromPledges(member.pledges) : [];
}

/**
 * The player's combined history. A source that cannot be reached right now is left out and
 * reported in `errors`, so the caller can fall back to the history it stored last time.
 */
export async function loadSponsorHistory(input: {
	discordId: string;
	githubUsername: string | null;
	nowMs?: number;
}): Promise<{ history: SponsorHistory; errors: string[] }> {
	const nowMs = input.nowMs ?? Date.now();
	const errors: string[] = [];
	const [github, patreon] = await Promise.all([
		input.githubUsername
			? fetchGithubSponsorEvents(input.githubUsername, nowMs).catch((error) => {
					errors.push(`GitHub: ${error instanceof Error ? error.message : String(error)}`);
					return [];
				})
			: Promise.resolve([]),
		fetchPatreonEvents(input.discordId).catch((error) => {
			errors.push(`Patreon: ${error instanceof Error ? error.message : String(error)}`);
			return [];
		}),
	]);
	return { history: buildSponsorHistory([...github, ...patreon], nowMs), errors };
}
