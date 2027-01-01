import assert from "node:assert/strict";
import { maxUsedCentsBeforeCharge, spendableRoyalSigils } from "../src/utils/sponsorPacks.js";
import {
	buildSponsorHistory,
	estimatedSponsorshipHistory,
	fetchGithubSponsorEvents,
	formatSponsorHistory,
	githubEventsFromActivities,
	patreonEventsFromPledges,
	withGithubPaidTotal,
	type GithubSponsorActivity,
} from "../src/utils/sponsorHistory.js";
import { getDirectSponsorMatch } from "../src/utils/githubSponsorDirect.js";

const monthly = (cents: number, name = "Tier") => ({ monthlyPriceInCents: cents, isOneTime: false, name });
const activity = (action: string, timestamp: string, tier = monthly(300), sponsorableLogin?: string): GithubSponsorActivity => ({
	action,
	timestamp,
	sponsorLogin: "player",
	...(sponsorableLogin ? { sponsorableLogin } : {}),
	tier,
});

// $3/month from 10 Jan, cancelled 20 Mar, back on 5 May at $5, read on 1 Jun:
// charges 10 Jan, 10 Feb, 10 Mar ($9) and 5 May ($5) = 1,400 Royal Sigils.
const now = Date.parse("2026-06-01T00:00:00Z");
const events = githubEventsFromActivities(
	[
		activity("NEW_SPONSORSHIP", "2026-01-10T12:00:00Z"),
		activity("CANCELLED_SPONSORSHIP", "2026-03-20T12:00:00Z"),
		activity("NEW_SPONSORSHIP", "2026-05-05T12:00:00Z", monthly(500)),
	],
	now,
);
const history = buildSponsorHistory(events, now);
assert.equal(history.totalCents, 1_400);
assert.equal(history.active, true);
assert.deepEqual(
	events.map((event) => event.kind),
	["subscribed", "payment", "payment", "payment", "cancelled", "resubscribed", "payment"],
);

// A one-time payment counts once, whenever it was made.
const oneTime = githubEventsFromActivities(
	[activity("NEW_SPONSORSHIP", "2026-02-01T00:00:00Z", { monthlyPriceInCents: 2_500, isOneTime: true, name: "One-time" })],
	now,
);
assert.equal(buildSponsorHistory(oneTime, now).totalCents, 2_500);
assert.equal(buildSponsorHistory(oneTime, now).active, false);

// An upgrade credits the prorated difference immediately, then re-prices later renewals:
// $5/month from 1 Feb, upgraded halfway through the 28-day cycle to $25 on 15 Feb.
const upgraded = githubEventsFromActivities(
	[activity("NEW_SPONSORSHIP", "2026-02-01T00:00:00Z", monthly(500)), activity("TIER_CHANGE", "2026-02-15T00:00:00Z", monthly(2_500))],
	now,
);
const upgradePayment = upgraded.find((event) => event.kind === "prorated-upgrade");
assert.equal(upgradePayment?.cents, 1_000, "half of the $20 difference for half of the remaining cycle");
assert.equal(buildSponsorHistory(upgraded, now).totalCents, 500 + 1_000 + 2_500 + 2_500 + 2_500 + 2_500, "1 Feb at $5, prorated upgrade, then Mar-Jun at $25");
assert.ok(formatSponsorHistory(buildSponsorHistory(upgraded, now)).includes("- 15: prorated upgrade $10 on GitHub · +1,000 Royal Sigils"));

// A downgrade moves no money: it never removes already-paid credit and only lowers later renewals.
const downgraded = githubEventsFromActivities(
	[activity("NEW_SPONSORSHIP", "2026-04-01T00:00:00Z", monthly(1_000)), activity("TIER_CHANGE", "2026-04-15T00:00:00Z", monthly(300))],
	now,
);
assert.equal(downgraded.some((event) => event.kind === "prorated-upgrade" || event.cents < 0), false);
assert.equal(buildSponsorHistory(downgraded, now).totalCents, 1_000 + 300 + 300, "1 Apr at $10, then May and Jun at $3");

// Sponsorships to different configured recipients are independent billing cycles.
const multiRecipientNow = Date.parse("2026-02-02T00:00:00Z");
const multiRecipient = githubEventsFromActivities(
	[
		activity("NEW_SPONSORSHIP", "2026-01-01T00:00:00Z", monthly(500), "target-a"),
		activity("NEW_SPONSORSHIP", "2026-01-10T00:00:00Z", monthly(1_000), "target-b"),
		activity("TIER_CHANGE", "2026-01-15T00:00:00Z", monthly(2_500), "target-a"),
	],
	multiRecipientNow,
);
assert.equal(multiRecipient.find((event) => event.kind === "prorated-upgrade")?.cents, 1_097);
assert.equal(buildSponsorHistory(multiRecipient, multiRecipientNow).totalCents, 500 + 1_097 + 2_500 + 1_000);

// A one-time sponsor who switches to a monthly tier keeps the same sponsorship, so GitHub can log
// the switch as a tier change. Regression: such a tier change was dropped because no monthly
// sponsorship was running, and so was every later upgrade. $20 once on 1 Mar, monthly $5 from
// 1 Apr (a 30-day cycle), upgraded to $25 on 16 Apr, read on 1 Jun.
const oneTimeThenMonthly = githubEventsFromActivities(
	[
		activity("NEW_SPONSORSHIP", "2026-03-01T00:00:00Z", { monthlyPriceInCents: 2_000, isOneTime: true, name: "$20 one-time" }),
		activity("TIER_CHANGE", "2026-04-01T00:00:00Z", monthly(500)),
		activity("TIER_CHANGE", "2026-04-16T00:00:00Z", monthly(2_500)),
	],
	now,
);
assert.deepEqual(
	oneTimeThenMonthly.map((event) => event.kind),
	["one-time", "subscribed", "tier-change", "prorated-upgrade", "payment", "payment"],
	"the switch itself is not credited a full month: GitHub prorates it to the sponsor's billing date",
);
assert.equal(oneTimeThenMonthly.find((event) => event.kind === "prorated-upgrade")?.cents, 1_000, "half of the $20 difference for half of April");
const oneTimeThenMonthlyHistory = buildSponsorHistory(oneTimeThenMonthly, now);
assert.equal(oneTimeThenMonthlyHistory.totalCents, 2_000 + 1_000 + 2_500 + 2_500, "one-time, prorated upgrade, May and Jun at $25");
assert.equal(oneTimeThenMonthlyHistory.active, true);
// GitHub charged $2.50 for the rest of the sponsor's billing month at the switch: its paid total
// credits exactly that, so the switch is neither skipped nor over-credited.
assert.equal(
	buildSponsorHistory(withGithubPaidTotal(oneTimeThenMonthly, 2_000 + 250 + 1_000 + 2_500 + 2_500, now), now).totalCents,
	2_000 + 250 + 1_000 + 2_500 + 2_500,
);

// GitHub's own lifetime total tops up what the activity model misses (GitHub bills on the
// sponsor's account billing date and prorates upgrades itself), and never lowers it.
const modeled = githubEventsFromActivities([activity("NEW_SPONSORSHIP", "2026-05-10T00:00:00Z", monthly(500))], now);
const topUpAt = Date.parse("2026-05-31T00:00:00Z");
const toppedUp = withGithubPaidTotal(modeled, 1_800, topUpAt);
assert.equal(buildSponsorHistory(toppedUp, now).totalCents, 1_800);
assert.deepEqual(toppedUp.at(-1), { atMs: topUpAt, source: "github", kind: "paid-total-top-up", cents: 1_300, tierName: null });
assert.equal(buildSponsorHistory(toppedUp, now).active, true, "a top-up does not end an active sponsorship");
assert.ok(formatSponsorHistory(buildSponsorHistory(toppedUp, now)).includes("- 31: $13 more paid on GitHub than its activity log shows · +1,300 Royal Sigils"));
assert.equal(withGithubPaidTotal(modeled, 300, topUpAt), modeled, "a lower GitHub total never takes modeled credit back");
assert.equal(withGithubPaidTotal(modeled, null, topUpAt), modeled, "unreadable totals leave the model as it is");

// A refund is never credited back by a paid total that predates it (or that counts it as paid):
// $5 once, refunded, while GitHub's total still says $5.
const refunded = githubEventsFromActivities(
	[
		activity("NEW_SPONSORSHIP", "2026-05-01T00:00:00Z", { monthlyPriceInCents: 500, isOneTime: true, name: "$5 one-time" }),
		activity("REFUND", "2026-05-03T00:00:00Z", { monthlyPriceInCents: 500, isOneTime: true, name: "$5 one-time" }),
	],
	now,
);
assert.equal(buildSponsorHistory(refunded, now).totalCents, 0);
assert.equal(withGithubPaidTotal(refunded, 500, topUpAt), refunded, "the stale $5 total does not restore the refund");
assert.equal(buildSponsorHistory(withGithubPaidTotal(refunded, 1_500, topUpAt), now).totalCents, 1_000, "a later $10 still tops up");

// Patreon: paid charges count, failed ones do not; a delete is a cancellation.
const patreon = patreonEventsFromPledges([
	{ type: "pledge_start", date: "2026-01-01T00:00:00Z", amountCents: 500, paymentStatus: null, tierTitle: "Hero" },
	{ type: "subscription", date: "2026-01-01T00:00:00Z", amountCents: 500, paymentStatus: "Paid", tierTitle: "Hero" },
	{ type: "subscription", date: "2026-02-01T00:00:00Z", amountCents: 500, paymentStatus: "Declined", tierTitle: "Hero" },
	{ type: "pledge_delete", date: "2026-02-03T00:00:00Z", amountCents: 0, paymentStatus: null, tierTitle: null },
]);
const combined = buildSponsorHistory([...events, ...patreon], now);
assert.equal(combined.totalCents, 1_900);

const lines = formatSponsorHistory(combined);
assert.equal(lines[0], "**May 2026**");
assert.ok(lines.includes("- 20: cancelled on GitHub"));
assert.ok(lines.includes("- 5: subscribed again on GitHub (Tier)"));
assert.ok(lines.includes("- 3: cancelled on Patreon"));

// `recordPackPurchase` charges only while `packUsedCents <= cap`, so the cap is what a player may
// already have spent. Regression: it was the post-purchase balance, which refused the Hero Pack
// as a "conflict" to a $40 sponsor who had already bought the Supporter and Adventurer packs.
const charges = (used: number, total: number, price: number) =>
	used <= maxUsedCentsBeforeCharge(used, total - used, price);
assert.ok(charges(1_300, 4_000, 2_500), "$27 left buys the $25 Hero Pack after $13 spent");
assert.ok(charges(0, 2_500, 2_500), "a first purchase may spend the whole balance");
assert.ok(charges(1_500, 4_000, 2_500), "spending exactly the rest is affordable");
assert.ok(!charges(1_600, 4_000, 2_500), "$24 left cannot buy the $25 Hero Pack");

// `/daily` earnings are Royal Sigils in the same account balance, including when the player
// has already spent every donated or admin-granted sigil.
assert.equal(
	spendableRoyalSigils({ sponsoredCents: 2_500, bonusCents: 0, dailyCents: 1, usedCents: 2_500 }),
	1,
);
assert.equal(
	spendableRoyalSigils({ sponsoredCents: null, bonusCents: 0, dailyCents: 7, usedCents: 2_500 }),
	0,
	"past pack spending is covered before new daily credit becomes spendable",
);
assert.equal(
	spendableRoyalSigils({ sponsoredCents: null, bonusCents: 100, dailyCents: 7, usedCents: 50 }),
	57,
	"daily and admin credit stay spendable even when donations cannot be read",
);

// GitHub's activity log unreadable: an active sponsorship is counted from the sponsorship itself
// (the estimate is already the total, here $40), and a cancelled one is not estimated at all.
const fallback = estimatedSponsorshipHistory(
	{ isActive: true, isOneTimePayment: false, estimatedTotalInCents: 4_000, totalEstimateStartsAt: "2026-10-15T00:00:00Z", tierName: "Tier" },
	now,
);
assert.equal(fallback?.totalCents, 4_000, "estimate is the sponsorship's own total, one event");
assert.equal(fallback?.active, true);
assert.equal(
	estimatedSponsorshipHistory(
		{ isActive: false, isOneTimePayment: false, estimatedTotalInCents: 4_000, totalEstimateStartsAt: "2026-10-15T00:00:00Z", tierName: "Tier" },
		now,
	),
	null,
	"a cancelled sponsorship is not estimated",
);
const oneTimeFallback = estimatedSponsorshipHistory(
	{ isActive: true, isOneTimePayment: true, estimatedTotalInCents: 2_500, totalEstimateStartsAt: "2026-02-01T00:00:00Z", tierName: null },
	now,
);
assert.equal(oneTimeFallback?.totalCents, 2_500);

// Cloudflare Workers `fetch()` sends no default User-Agent, and GitHub rejects requests
// without one with HTTP 403. Every GitHub sponsor API call must send an explicit User-Agent.
{
	const previousFetch = globalThis.fetch;
	const previousToken = process.env.GITHUB_TOKEN;
	const previousTargets = process.env.GITHUB_SPONSOR_TARGETS;
	const seenUserAgents: string[] = [];
	process.env.GITHUB_TOKEN = "test-token";
	process.env.GITHUB_SPONSOR_TARGETS = "theminesastudios";
	globalThis.fetch = (async (_input, init) => {
		const headers = new Headers(init?.headers);
		const userAgent = headers.get("user-agent")?.trim() ?? "";
		seenUserAgents.push(userAgent);
		if (!userAgent) {
			return new Response("Request forbidden by administrative rules.", { status: 403 });
		}
		const body = typeof init?.body === "string" ? init.body : "";
		if (body.includes("lifetimeReceivedSponsorshipValues")) {
			return new Response(
				JSON.stringify({
					data: {
						repositoryOwner: {
							lifetimeReceivedSponsorshipValues: {
								pageInfo: { hasNextPage: false, endCursor: null },
								nodes: [{ amountInCents: 500, sponsor: { login: "NewDonor" } }],
							},
						},
					},
				}),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		if (body.includes("isSponsoredBy")) {
			return new Response(
				JSON.stringify({ data: { repositoryOwner: { isSponsoredBy: true } } }),
				{ status: 200, headers: { "content-type": "application/json" } },
			);
		}
		return new Response(
			JSON.stringify({
				data: {
					repositoryOwner: {
						sponsorsActivities: {
							pageInfo: { hasNextPage: false, endCursor: null },
							nodes: [
								{
									action: "NEW_SPONSORSHIP",
									timestamp: "2026-12-15T12:00:00Z",
									sponsor: { login: "newdonor" },
									sponsorsTier: { monthlyPriceInCents: 500, isOneTime: true, name: "$5 one-time" },
								},
							],
						},
					},
				},
			}),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	}) as typeof fetch;

	try {
		const events = await fetchGithubSponsorEvents("newdonor", Date.parse("2026-12-26T00:00:00Z"));
		assert.equal(events.length, 1, "GitHub's $5 total matches the one-time payment, so no top-up");
		assert.equal(events[0]?.cents, 500);
		const direct = await getDirectSponsorMatch("newdonor");
		assert.equal(direct.isSponsor, true);
		assert.equal(seenUserAgents.length, 3, "activity log, paid totals and the direct sponsor check");
		assert.ok(seenUserAgents.every((ua) => ua.length > 0), "every GitHub request sends a User-Agent");
	} finally {
		globalThis.fetch = previousFetch;
		if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
		else process.env.GITHUB_TOKEN = previousToken;
		if (previousTargets === undefined) delete process.env.GITHUB_SPONSOR_TARGETS;
		else process.env.GITHUB_SPONSOR_TARGETS = previousTargets;
	}
}
