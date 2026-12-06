import { CommandBuilder } from "@minesa-org/mini-interaction";
import type { CommandInteraction } from "@minesa-org/mini-interaction";
import { interactionDiscordId } from "../utils/discordInteractions.js";
import { getGameAccountByDiscordId } from "../utils/gameAccount.js";
import { dailyRewardForStreak, recordDailyClaim } from "../utils/dailyReward.js";
import { getSponsorCredit } from "../utils/sponsorPacks.js";
import { COLORS, errorNotice, formatNumber, notice, v2 } from "../ui/containers.js";
import { emoji } from "../ui/emojis.js";
import { errorMessage, logError, logInfo } from "../utils/logger.js";

/**
 * `/daily` — the daily Royal Sigil reward.
 *
 * Royal Sigils are the account-level pack credit: donations, admin grants and daily claims
 * are added together, and `/packs` spends that balance. They are not Silver Sigils, the
 * character-level currency earned and spent in game. Because the Royal Sigil balance is
 * account-level, recording the claim in `dailyClaims` is itself the payment; there is no
 * character delivery to confirm or undo.
 */

const days = (count: number) => `**${count} day${count === 1 ? "" : "s"}**`;
const when = (ms: number) => `<t:${Math.floor(ms / 1000)}:R>`;

async function royalBalance(discordId: string): Promise<number | null> {
	const credit = await getSponsorCredit(discordId).catch(() => null);
	return typeof credit?.balanceCents === "number" ? credit.balanceCents : null;
}

export async function handleDaily(interaction: CommandInteraction) {
	const discordId = interactionDiscordId(interaction);
	if (!discordId) {
		return interaction.reply(errorNotice("Your Discord account could not be read from this interaction."));
	}
	interaction.deferReply({ flags: 64 });

	try {
		const account = await getGameAccountByDiscordId(discordId).catch(() => null);
		if (!account) {
			return interaction.editReply(
				v2(notice(COLORS.muted, "No game account linked", "Link your Discord account with `/account create` first.")),
			);
		}

		const claim = await recordDailyClaim(discordId);
		if (claim.status === "cooldown") {
			const balance = await royalBalance(discordId);
			return interaction.editReply(
				v2(
					notice(COLORS.muted, "Already claimed", [
						`Streak: ${days(claim.streak)}. Your next daily opens ${when(claim.nextClaimAtMs)} for **+${formatNumber(dailyRewardForStreak(claim.streak + 1))}** ${emoji("cur_royal_sigil")}.`,
						...(balance === null ? [] : [`Balance: **${formatNumber(balance)}** ${emoji("cur_royal_sigil")} Royal Sigils.`]),
					]),
				),
			);
		}

		const balance = await royalBalance(discordId);
		logInfo("daily", "claimed", { user: discordId, streak: claim.streak, reward: claim.reward });
		return interaction.editReply(
			v2(
				notice(COLORS.success, "Daily reward claimed", [
					`**+${formatNumber(claim.reward)}** ${emoji("cur_royal_sigil")} Royal Sigils${balance === null ? "" : ` — balance **${formatNumber(balance)}**`}.`,
					`-# ${formatNumber(claim.totalSigils)} earned from dailies in total.`,
					`Streak: ${days(claim.streak)}. Next daily ${when(claim.claimedAtMs + 24 * 3_600_000)} for **+${formatNumber(dailyRewardForStreak(claim.streak + 1))}**; miss it by a day and the streak starts over.`,
					"Royal Sigils are account credit spent in `/packs`; Silver Sigils stay in game.",
				]),
			),
		);
	} catch (error) {
		logError("daily", "failed", { user: discordId, error: errorMessage(error) });
		return interaction.editReply(errorNotice("The daily reward could not be claimed right now. Try again later."));
	}
}

export const dailyCommand = {
	data: new CommandBuilder()
		.setName("daily")
		.setDescription("Claim your daily Royal Sigils — one more for every day in a row"),
	handler: handleDaily,
};
