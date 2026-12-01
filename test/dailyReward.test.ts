import assert from "node:assert/strict";
import {
	DAILY_COOLDOWN_MS,
	dailyRewardForStreak,
	getDailyRoyalSigilTotal,
	nextDailyStreak,
	recordDailyClaim,
	setDailyCollectionForTests,
	type DailyClaimDocument,
} from "../src/utils/dailyReward.js";

const HOUR = 3_600_000;
const start = Date.UTC(2026, 10, 24, 15);

// 1st day → 1, 2nd → 2, …
assert.equal(dailyRewardForStreak(1), 1);
assert.equal(dailyRewardForStreak(2), 2);
assert.equal(dailyRewardForStreak(30), 30);

// Real time from the last claim: 24 h to the next, kept within 48 h.
const last: DailyClaimDocument = { _id: "u", lastClaimAtMs: start, streak: 4, totalSigils: 10 };
assert.equal(nextDailyStreak(null, start), 1);
assert.equal(nextDailyStreak(last, start + 23 * HOUR), null, "not before 24 hours");
assert.equal(nextDailyStreak(last, start + 24 * HOUR), 5);
assert.equal(nextDailyStreak(last, start + 48 * HOUR), 5);
assert.equal(nextDailyStreak(last, start + 49 * HOUR), 1, "more than 48 hours starts over");

function memoryCollection() {
	const docs = new Map<string, DailyClaimDocument>();
	const matches = (doc: DailyClaimDocument, filter: Record<string, unknown>) =>
		Object.entries(filter).every(([key, value]) => (doc as Record<string, unknown>)[key] === value);
	return {
		docs,
		async findOne(filter: Record<string, unknown>) {
			const doc = docs.get(String(filter._id));
			return doc && matches(doc, filter) ? { ...doc } : null;
		},
		async insertOne(doc: DailyClaimDocument) {
			if (docs.has(doc._id)) throw Object.assign(new Error("duplicate key"), { code: 11000 });
			docs.set(doc._id, { ...doc });
			return { acknowledged: true, insertedId: doc._id };
		},
		async updateOne(filter: Record<string, unknown>, update: { $set: Partial<DailyClaimDocument> }) {
			const doc = docs.get(String(filter._id));
			if (!doc || !matches(doc, filter)) return { matchedCount: 0, modifiedCount: 0 };
			docs.set(doc._id, { ...doc, ...update.$set });
			return { matchedCount: 1, modifiedCount: 1 };
		},
		async deleteOne(filter: Record<string, unknown>) {
			const doc = docs.get(String(filter._id));
			if (!doc || !matches(doc, filter)) return { deletedCount: 0 };
			docs.delete(doc._id);
			return { deletedCount: 1 };
		},
	};
}

const USER = "123456789012345678";

// Three days in a row pay 1, 2, 3; the running total is the Royal Sigil credit `/packs` reads.
{
	const collection = memoryCollection();
	setDailyCollectionForTests(collection);
	const first = await recordDailyClaim(USER, start);
	assert.equal(first.status === "claimed" && first.reward, 1);
	assert.equal(first.status === "claimed" && first.totalSigils, 1);
	const early = await recordDailyClaim(USER, start + 2 * HOUR);
	assert.equal(early.status, "cooldown");
	assert.equal(early.status === "cooldown" && early.nextClaimAtMs, start + DAILY_COOLDOWN_MS);
	const second = await recordDailyClaim(USER, start + 25 * HOUR);
	assert.equal(second.status === "claimed" && second.reward, 2);
	assert.equal(second.status === "claimed" && second.totalSigils, 3);
	const third = await recordDailyClaim(USER, start + 50 * HOUR);
	assert.equal(third.status === "claimed" && third.reward, 3);
	assert.equal(collection.docs.get(USER)?.totalSigils, 6);
	assert.equal(await getDailyRoyalSigilTotal(USER), 6);
	const lapsed = await recordDailyClaim(USER, start + 120 * HOUR);
	assert.equal(lapsed.status === "claimed" && lapsed.streak, 1);
	assert.equal(await getDailyRoyalSigilTotal(USER), 7);
}

// Two clicks at once: one claim, and therefore one payment.
{
	setDailyCollectionForTests(memoryCollection());
	const clicks = await Promise.all([recordDailyClaim(USER, start), recordDailyClaim(USER, start + 1)]);
	assert.deepEqual(clicks.map((click) => click.status).sort(), ["claimed", "cooldown"]);
	assert.equal(await getDailyRoyalSigilTotal(USER), 1);
}

setDailyCollectionForTests(null);
console.log("dailyReward: ok");
