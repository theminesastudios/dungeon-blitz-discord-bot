import {
	getPackLedger,
	getPlayerProfile,
	getStoredSponsorHistory,
	saveSponsorHistory,
	grantBonusCredit,
	removeBonusCredit,
	recordPackPurchase,
	refundPackPurchase,
	hasPackClaim,
	recordPackClaim,
	releasePackClaim,
	type PackPurchase,
} from "./gameWallet.js";
import {
	LockedCharacterError,
	applyPackRewardsToSave,
	findDefaultGameSaveCharacter,
	findGameUserIdForDiscord,
	listGameSaveCharacters,
	type GameSaveCharacterRef,
} from "./gameRewards.js";
import { emoji, type EmojiName } from "../ui/emojis.js";
import {
	buildSponsorHistory,
	estimatedSponsorshipHistory,
	loadSponsorHistory,
	type SponsorHistory,
} from "./sponsorHistory.js";
import { getSponsorDonationInfo } from "./githubSponsors.js";
import { getDailyRoyalSigilTotal } from "./dailyReward.js";

export type { GameCharacterOption } from "./gameRewards.js";

/** Discord role that unlocks the free Sponsor Pack claim. */
export const SPONSOR_ROLE_ID = "1365618632415248444";

/** How long a member must have been boosting the server to claim the Booster Pack. */
export const BOOSTER_PACK_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

/* ------------------------------------------------------------------
 * Pack rewards
 *
 * Each pack carries a concrete `rewards` table that the shop rolls and
 * writes straight into the buyer's game save, so nothing has to be
 * delivered by hand any more.
 * ------------------------------------------------------------------ */

/** Consumable IDs as they appear in the game's save (`consumables[].consumableID`). */
export type ConsumableId = "exp" | "gear" | "gold" | "material";

/** A concrete game reward: written into the save document at purchase time. */
export type PackReward =
	| {
			kind: "mount";
			mountId: number;
			mountIds?: number[];
			label: string;
			exclusive: boolean;
			/**
			 * `count` mounts from `fromIds` that the character does not own yet, chosen by the game
			 * server when it pays (`mountId` is 0 until then). Delivery results carry the mounts it chose.
			 */
			pick?: { fromIds: readonly number[]; count: number };
	  }
	| { kind: "dye"; dyeId: number; label: string; legendary: boolean }
	| { kind: "lockbox"; lockboxId: number; count: number; label: string }
	| { kind: "consumable"; consumableId: ConsumableId; count: number; label: string }
	| { kind: "gold"; amount: number }
	| { kind: "sigils"; amount: number }
	/** Trove keys: the character's `DragonKeys` balance, which opens trove chests. */
	| { kind: "keys"; amount: number }
	/** Mammoth Idols: an account balance, paid through the game server's idol route. */
	| { kind: "idols"; amount: number };

/** Reward pools the game maintains. Mount/dye IDs must match live game content. */
/*
 * Mount pools, from the game's `MountTypes.xml` (`IdolCost`):
 * - non-exclusive: the 100/150-idol mounts (Sponsor Pack's random roll);
 * - exclusive: every 340-idol mount (8, 11, 15, 17, 18–105).
 * The mounts that cannot be bought at all (Longma 7, The Nightmare 10, Masked
 * Crypthound 16, the trove mounts 106–108) are in neither pool.
 */
export const NON_EXCLUSIVE_MOUNT_IDS: readonly number[] = [1, 2, 3, 4, 5, 6, 9, 12, 13, 14];
export const EXCLUSIVE_MOUNT_IDS: readonly number[] = [
	8,
	11,
	15,
	17,
	...Array.from({ length: 105 - 18 + 1 }, (_, index) => 18 + index),
];
/** Every dye with rarity "L" in the game's `DyeTypes.json`, keyed by dye id. */
export const LEGENDARY_DYE_IDS = [
	1, 9, 10, 18, 24, 29, 33, 34, 44, 51, 66, 67, 85, 99, 136, 143, 181, 205, 211, 247,
] as const;

/** Ids from the game's `ConsumableTypes.json`. */
const EXP_POTION_ID = 8; // XPFindRegular, "Potion of XP Boost"
const GEAR_POTION_ID = 13; // GearFindRegular, "Potion of Gear Find"
const GOLD_POTION_ID = 6; // GoldFindRegular, "Potion of Gold Find"
const MATERIAL_POTION_ID = 7; // MaterialFindRegular, "Potion of Material Find"
/** `LockboxTypes.xml` id 1, the Treasure Trove; `DragonKeys` opens it. */
const TROVE_LOCKBOX_ID = 1;

export const CONSUMABLE_ID_BY_KIND: Record<ConsumableId, number> = {
	exp: EXP_POTION_ID,
	gear: GEAR_POTION_ID,
	gold: GOLD_POTION_ID,
	material: MATERIAL_POTION_ID,
};

function pickRandom<T>(values: readonly T[]): T {
	return values[Math.floor(Math.random() * values.length)];
}

/** `count` different values, so a pack promising "4 legendary dyes" never rolls the same one twice. */
function pickDistinct<T>(values: readonly T[], count: number): T[] {
	const pool = [...values];
	for (let index = pool.length - 1; index > 0; index -= 1) {
		const swap = Math.floor(Math.random() * (index + 1));
		[pool[index], pool[swap]] = [pool[swap], pool[index]];
	}
	return pool.slice(0, count);
}

/**
 * Random mounts are picked by the game server, from the live save, so a pack never hands out a
 * mount the player already has. Rolling them here could not see what the character owns.
 */
function mountPickReward(fromIds: readonly number[], count: number, exclusive: boolean): PackReward {
	return { kind: "mount", mountId: 0, exclusive, label: "Mount", pick: { fromIds: [...fromIds], count } };
}

function mountBundleReward(mountIds: number[], exclusive: boolean): PackReward {
	const first = mountIds[0] ?? 0;
	return {
		kind: "mount",
		mountId: first,
		mountIds: mountIds.length > 1 ? [...mountIds] : undefined,
		exclusive,
		label: "Mount",
	};
}

function dyeReward(dyeId: number): PackReward {
	return { kind: "dye", dyeId, legendary: true, label: "Legendary Dye" };
}

function lockboxReward(count: number): PackReward {
	return { kind: "lockbox", lockboxId: TROVE_LOCKBOX_ID, count, label: "Trove Chests" };
}

function consumableReward(kind: ConsumableId, count: number): PackReward {
	return { kind: "consumable", consumableId: kind, count, label: `${kind} potion` };
}

/** Builds the concrete reward list for a pack, rolling any random entries. */
export function buildPackRewards(pack: Pick<SponsorPack, "id">): PackReward[] {
	switch (pack.id) {
		case "sponsor":
			return [
				mountPickReward(NON_EXCLUSIVE_MOUNT_IDS, 1, false),
				{ kind: "gold", amount: 10_000 },
			];
		case "booster":
			return [
				lockboxReward(2),
				{ kind: "keys", amount: 2 },
				{ kind: "gold", amount: 10_000 },
				consumableReward("exp", 1),
			];
		case "supporter":
			return [
				{ kind: "keys", amount: 3 },
				lockboxReward(3),
				dyeReward(pickRandom(LEGENDARY_DYE_IDS)),
				{ kind: "gold", amount: 25_000 },
			];
		case "adventurer":
			return [
				{ kind: "keys", amount: 10 },
				lockboxReward(10),
				mountPickReward(EXCLUSIVE_MOUNT_IDS, 1, true),
				{ kind: "sigils", amount: 250 },
				...pickDistinct(LEGENDARY_DYE_IDS, 2).map((dyeId) => dyeReward(dyeId)),
				consumableReward("exp", 2),
			];
		case "hero":
			return [
				{ kind: "keys", amount: 25 },
				lockboxReward(25),
				mountPickReward(EXCLUSIVE_MOUNT_IDS, 3, true),
				{ kind: "sigils", amount: 750 },
				...pickDistinct(LEGENDARY_DYE_IDS, 4).map((dyeId) => dyeReward(dyeId)),
				{ kind: "gold", amount: 100_000 },
				consumableReward("exp", 2),
				consumableReward("gear", 2),
				consumableReward("gold", 2),
				consumableReward("material", 2),
			];
		case "champions":
			return [
				{ kind: "keys", amount: 50 },
				lockboxReward(50),
				// One bundle so the summary lists every exclusive mount as one line.
				mountBundleReward([...EXCLUSIVE_MOUNT_IDS], true),
				{ kind: "sigils", amount: 750 },
				...LEGENDARY_DYE_IDS.map((dyeId) => dyeReward(dyeId)),
				{ kind: "gold", amount: 250_000 },
				consumableReward("exp", 5),
				consumableReward("gear", 5),
				consumableReward("gold", 5),
				consumableReward("material", 5),
			];
		default: {
			const kit = KIT_PACKS.find((tier) => `kit-${tier.idols}` === pack.id);
			if (kit) return [{ kind: "idols", amount: kit.idols }, { kind: "gold", amount: kit.gold }];
			const keyChest = KEY_CHEST_PACKS.find((tier) => `key-chest-${tier.count}` === pack.id);
			if (keyChest) return [lockboxReward(keyChest.count), { kind: "keys", amount: keyChest.count }];
			return [];
		}
	}
}

/** Kit Packs: Mammoth Idols and gold, paid in Royal Sigils. */
const KIT_PACKS = [
	{ idols: 5, gold: 15_000, price: 50 },
	{ idols: 12, gold: 35_000, price: 100 },
	{ idols: 25, gold: 60_000, price: 180 },
	{ idols: 50, gold: 120_000, price: 300 },
] as const;

/** Key & Chest Packs: as many trove chests as keys to open them, paid in Royal Sigils. */
const KEY_CHEST_PACKS = [
	{ count: 1, price: 50 },
	{ count: 3, price: 100 },
	{ count: 8, price: 160 },
	{ count: 15, price: 280 },
] as const;

export type SponsorPack = {
	id: string;
	name: string;
	priceCents: number;
	emoji: EmojiName;
	color: number;
	items: string[];
	/** Banner image displayed in the pack shop. */
	imageUrl: string;
	/** When set, only members with this Discord role can claim the pack. */
	requiredRoleId?: string;
	/** When set, only members who have boosted the server for this many days can claim it. */
	requiredBoostDays?: number;
	/** Small packs sold in tiers are listed together in the shop. */
	group?: "kit" | "key-chest";
};

/**
 * Pack banners ship with the bot (`assets/packs/<id>.png`) and Vercel serves them as
 * static files. Always the production host: a preview deployment sits behind Vercel's
 * login wall, where Discord's media proxy cannot fetch the image.
 */
const PRODUCTION_HOST = "discord-github-assistant-bot.vercel.app";

function packImageUrl(packId: string): string {
	const host =
		process.env.VERCEL_PROJECT_PRODUCTION_URL?.trim().replace(/^https?:\/\//, "").replace(/\/$/, "") ||
		PRODUCTION_HOST;
	return `https://${host}/assets/packs/${packId}.png`;
}

/** A pack reward together with the character that received it. */
export type PackRewardDelivery = {
	reward: PackReward;
	characterName: string;
};

/** Delivery result for one pack purchase. */
export type PackRewardDeliveryResult = {
	status: "delivered" | "failed";
	delivery: PackRewardDelivery;
	error?: string;
	/** What the game server reports the field reads after the delivery. */
	verified?: string;
};

// Prices mirror the community pack sheet; credit comes from what each sponsor has donated.
export const SPONSOR_PACKS: SponsorPack[] = [
	{
		id: "sponsor",
		name: "Sponsor Pack",
		priceCents: 0,
		emoji: "item_mount",
		color: 0xf1f1f1,
		items: ["1 random non-exclusive mount", "10,000 golds"],
		imageUrl: packImageUrl("sponsor"),
		requiredRoleId: SPONSOR_ROLE_ID,
	},
	{
		id: "booster",
		name: "Booster Pack",
		priceCents: 0,
		emoji: "item_trove_chest",
		color: 0xf47fff,
		items: ["2 trove chests", "2 trove keys", "10,000 golds", "1 EXP potion"],
		imageUrl: packImageUrl("booster"),
		requiredBoostDays: BOOSTER_PACK_DAYS,
	},
	{
		id: "supporter",
		name: "Supporter Pack",
		priceCents: 300,
		emoji: "cur_dragon_key",
		color: 0x4fc3f7,
		items: [
			"3 trove keys",
			"3 trove chests",
			"1 legendary dye",
			"25,000 golds",
		],
		imageUrl: packImageUrl("supporter"),
	},
	{
		id: "adventurer",
		name: "Adventurer Pack",
		priceCents: 1_000,
		emoji: "item_mount_exclusive",
		color: 0xe2582b,
		items: [
			"10 trove keys",
			"10 trove chests",
			"1 exclusive mount",
			"250 sigils coins",
			"2 legendary dyes",
			"2 EXP potions",
		],
		imageUrl: packImageUrl("adventurer"),
	},
	{
		id: "hero",
		name: "Hero Pack",
		priceCents: 2_500,
		emoji: "item_dye_legendary",
		color: 0x2c3e50,
		items: [
			"25 trove keys",
			"25 trove chests",
			"3 exclusive mounts",
			"750 sigils coins",
			"4 legendary dyes",
			"100,000 golds",
			"2 EXP potions",
			"2 gear potions",
			"2 gold potions",
			"2 material potions",
		],
		imageUrl: packImageUrl("hero"),
	},
	{
		id: "champions",
		name: "Champions' Pack",
		priceCents: 10_000,
		emoji: "cur_royal_sigil",
		color: 0x0e8f6e,
		items: [
			"50 trove keys",
			"50 trove chests",
			"ALL exclusive mounts",
			"750 sigils coins",
			"ALL legendary dyes",
			"250,000 golds",
			"5 EXP potions",
			"5 gear potions",
			"5 gold potions",
			"5 material potions",
			"Custom Discord role",
			"Rename an NPC",
		],
		imageUrl: packImageUrl("champions"),
	},
];

SPONSOR_PACKS.push(
	...KIT_PACKS.map((tier): SponsorPack => ({
		id: `kit-${tier.idols}`,
		name: `Kit Pack · ${tier.idols} idols`,
		priceCents: tier.price,
		emoji: "item_mammoth_idol",
		color: 0x3b82f6,
		items: [`${tier.idols} mammoth idols`, `${tier.gold.toLocaleString("en-US")} golds`],
		imageUrl: packImageUrl("kit"),
		group: "kit",
	})),
	...KEY_CHEST_PACKS.map((tier): SponsorPack => ({
		id: `key-chest-${tier.count}`,
		name: `Key & Chest Pack · ${tier.count}`,
		priceCents: tier.price,
		emoji: "item_trove_chest",
		color: 0xf5c518,
		items: [
			`${tier.count} trove ${tier.count === 1 ? "chest" : "chests"}`,
			`${tier.count} trove chest ${tier.count === 1 ? "key" : "keys"}`,
		],
		imageUrl: packImageUrl("key-chest"),
		group: "key-chest",
	})),
);

export function findSponsorPack(packId: string): SponsorPack | null {
	return SPONSOR_PACKS.find((pack) => pack.id === packId) ?? null;
}

/** A credit amount as a bare number: `1,250`. Balances are stored in cents, one cent per credit. */
export function formatCreditAmount(cents: number): string {
	return cents.toLocaleString("en-US");
}

/** A Royal Sigil amount for players: `1,250 Royal Sigils`. $1 paid is 100 Royal Sigils. */
export function formatCredits(cents: number): string {
	const icon = emoji("item_royal_sigil");
	return `${icon ? `${icon} ` : ""}${formatCreditAmount(cents)} ${cents === 1 ? "Royal Sigil" : "Royal Sigils"}`;
}

export type SponsorCredit = {
	githubUsername: string;
	isSponsor: boolean;
	/**
	 * Everything the player has paid on GitHub Sponsors and Patreon, one cent per Royal Sigil,
	 * or `null` when neither could be read and nothing was stored before.
	 */
	sponsoredCents: number | null;
	history?: SponsorHistory;
	/** Admin-granted bonus credit that is added on top of the donation total. */
	bonusCents: number;
	/** Royal Sigils earned from `/daily`, spent or not. */
	dailyCents: number;
	usedCents: number;
	balanceCents: number | null;
	purchases: PackPurchase[];
};

/** Spendable Royal Sigils from donations, admin credit and dailies after pack purchases. */
export function spendableRoyalSigils(input: {
	sponsoredCents: number | null;
	bonusCents: number;
	dailyCents: number;
	usedCents: number;
}): number | null {
	const earnedCents = input.bonusCents + input.dailyCents;
	if (input.sponsoredCents === null) {
		return earnedCents > 0 ? Math.max(0, earnedCents - input.usedCents) : null;
	}
	return Math.max(0, input.sponsoredCents + earnedCents - input.usedCents);
}

async function currentGithubSponsorshipHistory(githubUsername: string): Promise<SponsorHistory | null> {
	const sponsorship = await getSponsorDonationInfo(githubUsername);
	if (!sponsorship) return null;
	return estimatedSponsorshipHistory(sponsorship, Date.now());
}

/**
 * A player's Royal Sigils: 100 for every $1 they have paid on GitHub Sponsors (monthly and
 * one-time) and Patreon, plus admin-granted bonus and `/daily` earnings, minus what they have
 * spent on packs. The history is stored on the profile each time it is read, and a source that
 * cannot be reached falls back to its stored events, so an outage never empties a balance.
 */
export async function getSponsorCredit(
	discordId: string,
): Promise<SponsorCredit | null> {
	const normalized = discordId.trim();
	const profile = await getPlayerProfile(`profile:${normalized}`);
	if (!profile?.discordUserId) {
		// `/daily` needs only a game account, not a character or linked-role profile. Its
		// account credit must remain visible before either of those exists.
		const dailyCents = await getDailyRoyalSigilTotal(normalized);
		if (dailyCents <= 0) return null;
		return {
			githubUsername: "",
			isSponsor: false,
			sponsoredCents: 0,
			bonusCents: 0,
			dailyCents,
			usedCents: 0,
			balanceCents: dailyCents,
			purchases: [],
		};
	}

	const [ledger, loaded, stored, dailyCents] = await Promise.all([
		getPackLedger(normalized),
		loadSponsorHistory({ discordId: normalized, githubUsername: profile.githubUsername }),
		getStoredSponsorHistory(normalized).catch(() => null),
		getDailyRoyalSigilTotal(normalized),
	]);
	let history: SponsorHistory | null = loaded.history;
	if (loaded.errors.length > 0) {
		console.warn(`[sponsorPacks] Donation history incomplete for ${normalized}: ${loaded.errors.join("; ")}`);
		const failed = new Set(loaded.errors.map((error) => (error.startsWith("GitHub") ? "github" : "patreon")));
		const kept = loaded.history.events.filter((event) => !failed.has(event.source));
		const fallback = (stored?.events ?? []).filter((event) => failed.has(event.source));
		history = stored || kept.length > 0 ? buildSponsorHistory([...kept, ...fallback], loaded.history.fetchedAtMs) : null;
		// GitHub's activity log is unreadable and nothing is stored yet: count an active sponsorship
		// from the sponsorship itself, so a paying sponsor is not locked out of packs. Not stored.
		if (!history && profile.githubUsername) {
			history = await currentGithubSponsorshipHistory(profile.githubUsername).catch(() => null);
		}
	} else {
		await saveSponsorHistory(normalized, loaded.history).catch((error) =>
			console.warn(`[sponsorPacks] Could not store donation history for ${normalized}:`, error),
		);
	}

	const sponsoredCents = history ? history.totalCents : null;
	return {
		githubUsername: profile.githubUsername ?? "",
		isSponsor: profile.isSponsor === true || (sponsoredCents ?? 0) > 0,
		sponsoredCents,
		...(history ? { history } : {}),
		bonusCents: ledger.bonusCents,
		dailyCents,
		usedCents: ledger.usedCents,
		// Unknown donations only hide the donated part; daily and bonus credit stay spendable.
		balanceCents: spendableRoyalSigils({
			sponsoredCents,
			bonusCents: ledger.bonusCents,
			dailyCents,
			usedCents: ledger.usedCents,
		}),
		purchases: ledger.purchases,
	};
}

/**
 * Grants bonus spendable credit (in cents) to a player. This is how external
 * donations that GitHub cannot see (PayPal, Ko-fi, …) become pack credit: the
 * dollar amount is converted 1:1 to cents of credit on their linked profile.
 */
export async function addCreditsToPlayer(input: {
	discordId: string;
	/** Dollar amount to credit, e.g. 12.5 for $12.50. */
	dollars: number;
	grantedByDiscordId: string;
	note?: string;
}): Promise<
	| { status: "ok"; cents: number; totalBonusCents: number }
	| { status: "no-profile" }
	| { status: "not-linked" }
> {
	const cents = Math.round(input.dollars * 100);
	if (!Number.isFinite(input.dollars) || cents <= 0) {
		throw new Error("Credit amount must be a positive dollar amount");
	}

	// The credit ledger lives on the linked profile, so a Discord account with
	// no profile (or no linked GitHub) has nowhere to store the credit.
	const profile = await getPlayerProfile(`profile:${input.discordId.trim()}`);
	if (!profile?.discordUserId) return { status: "no-profile" };
	if (!profile.githubUsername) return { status: "not-linked" };

	const granted = await grantBonusCredit(
		profile.discordUserId,
		cents,
		input.grantedByDiscordId,
		input.note,
	);
	if (!granted) return { status: "no-profile" };

	const ledger = await getPackLedger(profile.discordUserId);
	return { status: "ok", cents, totalBonusCents: ledger.bonusCents };
}

/**
 * Takes back bonus credit an admin granted with `addCreditsToPlayer`, e.g. one entered by
 * mistake. Only bonus credit can be removed — what GitHub reports for a sponsorship is not
 * the bot's to change — and never more than the player holds, so the answer for too large
 * an amount says how much there is. Credits already spent on packs stay spent: removing
 * them leaves the player's spendable balance at zero until new credit covers the gap.
 */
export async function removeCreditsFromPlayer(input: {
	discordId: string;
	/** Dollar amount to take back, e.g. 12.5 for $12.50 (1,250 credits). */
	dollars: number;
	removedByDiscordId: string;
	note?: string;
}): Promise<
	| { status: "ok"; cents: number; totalBonusCents: number }
	| { status: "insufficient"; cents: number; totalBonusCents: number }
	| { status: "no-profile" }
> {
	const cents = Math.round(input.dollars * 100);
	if (!Number.isFinite(input.dollars) || cents <= 0) {
		throw new Error("Credit amount must be a positive dollar amount");
	}
	const removed = await removeBonusCredit(
		input.discordId,
		cents,
		input.removedByDiscordId,
		input.note,
	);
	if (removed.status === "no-profile") return removed;
	return { status: removed.status, cents, totalBonusCents: removed.bonusCents };
}

/**
 * The most a player may already have spent for this charge to still be affordable: the
 * ledger's `packUsedCents` is matched against it before the price is added. That is what they
 * have spent plus what is left, minus the price. Passing the post-purchase balance instead
 * (`balance - price`) compared spent cents against remaining cents, so anyone who had bought a
 * pack before was refused a bigger one as a "conflict" even with enough credit left.
 */
export function maxUsedCentsBeforeCharge(
	usedCents: number,
	balanceCents: number,
	priceCents: number,
): number {
	return usedCents + balanceCents - priceCents;
}

export type PackPurchaseResult =
	| { status: "ok"; pack: SponsorPack; credit: SponsorCredit; deliveries: PackRewardDeliveryResult[] }
	| { status: "no-profile" }
	| { status: "not-sponsor" }
	| { status: "credit-unknown" }
	| { status: "insufficient"; pack: SponsorPack; balanceCents: number }
	| { status: "missing-role"; pack: SponsorPack }
	/** `boostedDays` is how long they have boosted so far, or null when not boosting. */
	| { status: "not-boosting"; pack: SponsorPack; boostedDays: number | null }
	| { status: "already-claimed"; pack: SponsorPack }
	| { status: "conflict"; pack: SponsorPack }
	| {
			status: "no-character";
			pack: SponsorPack;
			/** Player-facing explanation of why delivery failed. */
			reason: string;
			/** Per-reward outcomes when the save was reachable but the writes failed. */
			deliveries: PackRewardDeliveryResult[];
	  };

function hasNoSuccessfulDelivery(deliveries: PackRewardDeliveryResult[]): boolean {
	return deliveries.length > 0 && deliveries.every((outcome) => outcome.status !== "delivered");
}

function failedDeliveryReason(deliveries: PackRewardDeliveryResult[]): string {
	return (
		deliveries.find((outcome) => outcome.status === "failed")?.error ??
		"The rewards could not be delivered."
	);
}

/** Best-effort revert of a charge whose rewards never landed; failures are logged for follow-up. */
async function refundQuietly(discordId: string, purchase: PackPurchase): Promise<boolean> {
	try {
		return await refundPackPurchase(discordId.trim(), purchase);
	} catch (error) {
		console.error("[sponsorPacks] Automatic refund failed:", error);
		return false;
	}
}

/**
 * One shop purchase, start to finish.
 *
 * Order of operations matters: credit is deducted (or the claim recorded)
 * atomically first, and only then are rewards rolled and written. A charge or
 * free claim that is not followed by at least one successful reward write —
 * including a locked target character — is reverted automatically, so a player
 * can never lose credit or burn the one-time Sponsor claim to a broken save.
 * The failure is reported as `no-character` with the delivery errors; unexpected
 * infrastructure errors still throw, after the same revert.
 *
 * Every network lookup — the profile, the ledger and the GitHub donation total —
 * is done before the charge, and the post-purchase balance is derived locally.
 * Delivery therefore runs with no remote round trip behind it, so the
 * confirmation reply cannot be outlived by a slow dependency.
 */
/** What the interaction says about the buyer, for the role- and boost-gated packs. */
export type PackMember = {
	roleIds?: string[];
	/** `member.premium_since`: when they started boosting, or null/absent when they are not. */
	premiumSince?: string | null;
};

/** Whole days since the member started boosting, or null when they are not boosting. */
export function boostedDays(premiumSince: string | null | undefined, nowMs = Date.now()): number | null {
	const sinceMs = premiumSince ? Date.parse(premiumSince) : Number.NaN;
	if (!Number.isFinite(sinceMs)) return null;
	return Math.max(0, Math.floor((nowMs - sinceMs) / DAY_MS));
}

/** Where a player stands on a free pack, shown before they press Claim. */
export type FreePackStatus =
	| { kind: "eligible" }
	| { kind: "missing-role"; roleId: string }
	| { kind: "boosting"; boostedDays: number | null; requiredDays: number }
	| { kind: "claimed" };

/**
 * The same gates `purchaseSponsorPack` applies to a free pack, read without claiming it,
 * so the shop can say "you can claim this" or why not. Null for a paid pack. A lookup
 * that fails reports eligible: the claim itself still checks, so the worst case is a
 * button that answers "already claimed".
 */
export async function getFreePackStatus(
	discordId: string,
	pack: SponsorPack,
	member: PackMember,
): Promise<FreePackStatus | null> {
	if (pack.priceCents !== 0) return null;
	if (pack.requiredRoleId && !(member.roleIds ?? []).includes(pack.requiredRoleId)) {
		return { kind: "missing-role", roleId: pack.requiredRoleId };
	}
	if (pack.requiredBoostDays !== undefined) {
		const days = boostedDays(member.premiumSince);
		if (days === null || days < pack.requiredBoostDays) {
			return { kind: "boosting", boostedDays: days, requiredDays: pack.requiredBoostDays };
		}
	}
	try {
		const claimed =
			pack.requiredBoostDays !== undefined
				? await hasPackClaim(discordId, pack.id)
				: (await getPackLedger(discordId.trim())).purchases.some(
						(purchase) => purchase.packId === pack.id,
					);
		return claimed ? { kind: "claimed" } : { kind: "eligible" };
	} catch {
		return { kind: "eligible" };
	}
}

export async function purchaseSponsorPack(
	discordId: string,
	packId: string,
	member: PackMember = {},
	targetCharacterName?: string,
): Promise<PackPurchaseResult> {
	const pack = findSponsorPack(packId);
	if (!pack) return { status: "no-profile" };

	if (pack.requiredRoleId && !(member.roleIds ?? []).includes(pack.requiredRoleId)) {
		return { status: "missing-role", pack };
	}

	if (pack.requiredBoostDays !== undefined) {
		const days = boostedDays(member.premiumSince);
		if (days === null || days < pack.requiredBoostDays) {
			return { status: "not-boosting", pack, boostedDays: days };
		}
		return claimBoosterPack(discordId, pack, targetCharacterName);
	}

	// The Sponsor Pack is a free claim gated by the Sponsor role, so it costs no
	// credit — but each player can only claim it once.
	if (pack.priceCents === 0) {
		const profile = await getPlayerProfile(`profile:${discordId.trim()}`);
		if (!profile) return { status: "no-profile" };

		const ledger = await getPackLedger(discordId.trim());
		if (ledger.purchases.some((purchase) => purchase.packId === pack.id)) {
			return { status: "already-claimed", pack };
		}

		// Read the sponsor balance before the claim is recorded rather than after
		// delivery. This is the only GitHub round trip on the free path, and
		// paying for it up front keeps the acknowledgement edit off the network's
		// critical path — a slow GitHub response must never outlive the
		// interaction and leave the player on an endless "thinking" state.
		const credit = await getSponsorCredit(discordId).catch(() => null);

		const purchase: PackPurchase = {
			packId: pack.id,
			packName: pack.name,
			purchasedAtMs: Date.now(),
			priceCents: 0,
		};
		const recorded = await recordPackPurchase(
			discordId.trim(),
			purchase,
			Number.MAX_SAFE_INTEGER,
		);
		if (!recorded) return { status: "conflict", pack };

		let deliveries: PackRewardDeliveryResult[];
		try {
			deliveries = await deliverPackRewards(discordId, pack, targetCharacterName);
		} catch (error) {
			// The claim is already on the ledger — release it before surfacing the
			// failure so the one-time pack is never burned by a bad delivery.
			await refundQuietly(discordId.trim(), purchase);
			if (error instanceof LockedCharacterError) {
				return { status: "no-character", pack, reason: error.message, deliveries: [] };
			}
			throw error;
		}
		if (hasNoSuccessfulDelivery(deliveries)) {
			await refundQuietly(discordId.trim(), purchase);
			return {
				status: "no-character",
				pack,
				reason: failedDeliveryReason(deliveries),
				deliveries,
			};
		}

		return {
			status: "ok",
			pack,
			deliveries,
			credit: credit ?? {
				githubUsername: profile.githubUsername ?? "",
				isSponsor: profile.isSponsor === true,
				sponsoredCents: null,
				bonusCents: ledger.bonusCents,
				dailyCents: 0,
				usedCents: ledger.usedCents,
				balanceCents:
					ledger.bonusCents > 0 ? ledger.bonusCents - ledger.usedCents : null,
				purchases: [...ledger.purchases, purchase],
			},
		};
	}

	let credit: SponsorCredit | null;
	try {
		credit = await getSponsorCredit(discordId);
	} catch {
		return { status: "credit-unknown" };
	}
	if (!credit) return { status: "no-profile" };
	if (!credit.isSponsor && credit.bonusCents <= 0 && credit.dailyCents <= 0) return { status: "not-sponsor" };
	if (credit.balanceCents === null) return { status: "credit-unknown" };
	if (credit.balanceCents < pack.priceCents) {
		return { status: "insufficient", pack, balanceCents: credit.balanceCents };
	}

	// Charge first so a double-click can never double-deliver, then deliver.
	const purchase: PackPurchase = {
		packId: pack.id,
		packName: pack.name,
		priceCents: pack.priceCents,
		purchasedAtMs: Date.now(),
	};
	const recorded = await recordPackPurchase(
		discordId.trim(),
		purchase,
		maxUsedCentsBeforeCharge(credit.usedCents, credit.balanceCents, pack.priceCents),
	);
	if (!recorded) return { status: "conflict", pack };

	let deliveries: PackRewardDeliveryResult[];
	try {
		deliveries = await deliverPackRewards(discordId, pack, targetCharacterName);
	} catch (error) {
		// The charge is already on the ledger — revert it before surfacing the
		// failure so a broken delivery never costs the player money.
		await refundQuietly(discordId.trim(), purchase);
		if (error instanceof LockedCharacterError) {
			return { status: "no-character", pack, reason: error.message, deliveries: [] };
		}
		throw error;
	}
	if (hasNoSuccessfulDelivery(deliveries)) {
		await refundQuietly(discordId.trim(), purchase);
		return {
			status: "no-character",
			pack,
			reason: failedDeliveryReason(deliveries),
			deliveries,
		};
	}

	// The new balance is derived from the charge we just recorded. Re-reading the
	// credit here would add a profile lookup, three wallet searches and a second
	// GitHub request *after* delivery, which is exactly where a slow dependency
	// outlives the interaction and strands the player on "thinking…".
	return {
		status: "ok",
		pack,
		deliveries,
		credit: {
			...credit,
			usedCents: credit.usedCents + pack.priceCents,
			balanceCents:
				credit.balanceCents === null
					? null
					: Math.max(0, credit.balanceCents - pack.priceCents),
			purchases: [...credit.purchases, purchase],
		},
	};
}

/**
 * The Booster Pack: free and once per player, like the Sponsor Pack, but a booster
 * need not have a linked profile, so the claim is recorded in `packClaims` instead
 * of the profile ledger. No credit is involved; the result carries an empty credit
 * so the confirmation renders the same way.
 */
async function claimBoosterPack(
	discordId: string,
	pack: SponsorPack,
	targetCharacterName?: string,
): Promise<PackPurchaseResult> {
	const claimedAtMs = await recordPackClaim(discordId, pack.id);
	if (claimedAtMs === null) return { status: "already-claimed", pack };
	const release = () =>
		releasePackClaim(discordId, pack.id, claimedAtMs).catch((error) => {
			console.error("[sponsorPacks] Could not release a failed Booster Pack claim:", error);
			return false;
		});

	let deliveries: PackRewardDeliveryResult[];
	try {
		deliveries = await deliverPackRewards(discordId, pack, targetCharacterName);
	} catch (error) {
		await release();
		if (error instanceof LockedCharacterError) {
			return { status: "no-character", pack, reason: error.message, deliveries: [] };
		}
		throw error;
	}
	if (hasNoSuccessfulDelivery(deliveries)) {
		await release();
		return { status: "no-character", pack, reason: failedDeliveryReason(deliveries), deliveries };
	}

	const purchase: PackPurchase = {
		packId: pack.id,
		packName: pack.name,
		priceCents: 0,
		purchasedAtMs: claimedAtMs,
	};
	return {
		status: "ok",
		pack,
		deliveries,
		credit: {
			githubUsername: "",
			isSponsor: false,
			sponsoredCents: null,
			bonusCents: 0,
			dailyCents: 0,
			usedCents: 0,
			balanceCents: null,
			purchases: [purchase],
		},
	};
}

/**
 * Rolls the pack's rewards and has the game server pay them to the buyer's
 * character (the live one when they are in game, the stored save when not).
 *
 * When the buyer picked a target character, the whole pack goes there and a
 * locked pick throws `LockedCharacterError` before anything is written. The
 * fallback is their most recently updated unlocked character — resolved from
 * the game user id so the write can only ever land on the buyer's own save.
 */
export async function deliverPackRewards(
	discordId: string,
	pack: SponsorPack,
	targetCharacterName?: string,
): Promise<PackRewardDeliveryResult[]> {
	const rewards = buildPackRewards(pack);
	// A pack that rolls nothing must not charge and then hand back an empty delivery list:
	// throwing here reverts the charge, which is the only honest outcome for a misconfigured pack.
	if (rewards.length === 0) {
		throw new Error(
			`${pack.name} has no rewards configured, so nothing was delivered. Your credit has been refunded.`,
		);
	}

	const userId = await findGameUserIdForDiscord(discordId);
	if (userId === null) {
		return noCharacterResults(rewards, targetCharacterName);
	}

	let character: GameSaveCharacterRef | null = null;
	if (targetCharacterName) {
		const characters = await listGameSaveCharacters(discordId);
		const wanted = targetCharacterName.trim().toLowerCase();
		const match = characters.find((option) => option.name.toLowerCase() === wanted);
		if (!match) {
			return rewards.map((reward) => ({
				status: "failed" as const,
				delivery: { reward, characterName: targetCharacterName },
				error: "The chosen character no longer exists on your save. Pick another and buy the pack again.",
			}));
		}
		if (match.locked === true) {
			throw new LockedCharacterError(match.name);
		}
		character = { userId, characterName: match.name };
	}
	if (!character) {
		character = await findDefaultGameSaveCharacter(discordId, userId);
	}
	if (!character) {
		return noCharacterResults(rewards, targetCharacterName);
	}

	return applyPackRewardsToSave(
		character.userId,
		character.characterName,
		rewards,
		`pack:${pack.id} discord:${discordId.trim()}`,
	);
}

function noCharacterResults(
	rewards: PackReward[],
	targetCharacterName?: string,
): PackRewardDeliveryResult[] {
	return rewards.map((reward) => ({
		status: "failed" as const,
		delivery: { reward, characterName: targetCharacterName ?? "(no character found)" },
		error: "No game save character found for your Discord account. Create one in-game, then claim the pack again.",
	}));
}
