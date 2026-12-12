import type { AutocompleteContext, CommandInteraction } from "mini-interactions";
import { waitUntil } from "../utils/background.js";
import {
  canManageGuild,
  interactionActorLabel,
  interactionDiscordId,
} from "../utils/discordInteractions.js";
import {
  banDurationSeconds,
  banGamePlayer,
  formatBanDuration,
  formatBanPenalty,
  unbanGamePlayer,
  type BanDurationChoice,
  type BanPenaltyChoice,
} from "../utils/gameModeration.js";
import {
  findGameWallet,
  formatCharacterLabel,
  formatOwner,
  searchModerationTargets,
  type GameWalletSummary,
} from "../utils/gameWallet.js";
import { publishGameLog, type GameLogField } from "../utils/gameLogChannel.js";
import { COLORS, notice, v2 } from "../ui/containers.js";


/** Reports a moderation action to the operator log without holding up the reply. */
function reportModeration(event: string, title: string, fields: GameLogField[]) {
  const promise = publishGameLog({ event, title, fields });
  try {
    waitUntil(promise);
  } catch {
    void promise.catch(() => {});
  }
}

/**
 * Resolves the `player` option to a live character. Autocomplete picks arrive as wallet
 * selectors; free text falls back to an exact character-name or game-user-id match across
 * every save — including players who never linked Discord, which is exactly who this
 * command exists for.
 */
async function resolveTarget(input: string): Promise<GameWalletSummary | null> {
  const direct = await findGameWallet(input).catch((error) => {
    console.error("[moderation] Wallet lookup failed:", error);
    return null;
  });
  if (direct) return direct;
  const matches = await searchModerationTargets(input);
  const lowered = input.trim().toLowerCase();
  return (
    matches.find((wallet) => wallet.characterName.toLowerCase() === lowered) ??
    matches[0] ??
    null
  );
}

/** How the target is named in replies and the operator log: character first, Discord when linked. */
function targetLabel(wallet: GameWalletSummary): string {
  const owner = wallet.owner ? `<@${wallet.owner.discordId}>` : formatOwner(null);
  return `**${wallet.characterName}** (${owner})`;
}

/**
 * `/admin ban` applies a lockout or chat timeout, and `/admin unban` lifts it. The picker
 * names a game character — not a Discord member — so a player who is not on Discord can still
 * be punished. The bot resolves the character to their game user and asks the game server to
 * enforce or lift the penalty — the game server is the only process that can refuse a login,
 * drop a live session, or mute in-game chat.
 */
export async function handleBan(interaction: CommandInteraction) {
  if (!canManageGuild(interaction)) {
    return interaction.reply(v2(notice(COLORS.muted, "Not allowed", "You need the **Manage Server** permission to ban a player from the game.")));
  }

  const playerInput = interaction.options.getString("player", true)!.trim();
  const durationChoice = interaction.options.getString(
    "duration",
    true,
  ) as BanDurationChoice;
  const penaltyChoice = interaction.options.getString(
    "penalty",
    true,
  ) as BanPenaltyChoice;
  const reason = interaction.options.getString("reason", false)?.trim() || undefined;
  const actorId = interactionDiscordId(interaction);

  const durationSeconds = banDurationSeconds(durationChoice);
  const durationLabel = formatBanDuration(durationSeconds);

  interaction.deferReply({ flags: 64 });
  try {
    const wallet = await resolveTarget(playerInput);
    if (!wallet || !wallet.gameUserId) {
      return interaction.editReply(v2(notice(COLORS.muted, "Nothing to do", `No Dungeon Blitz player matches **${playerInput.slice(0, 100)}**. Pick a character from the suggestions.`)));
    }
    const label = targetLabel(wallet);
    if (actorId && wallet.owner?.discordId === actorId) {
      return interaction.editReply(v2(notice(COLORS.muted, "Check the target", "You cannot ban yourself.")));
    }

    const result = await banGamePlayer({
      userId: wallet.gameUserId,
      durationSeconds,
      penalty: penaltyChoice,
      reason,
      bannedByDiscordId: actorId,
    });
    // A game server older than penalty modes ignores the field and always applies the
    // legacy full punishment, so a missing echo means full rather than what was requested.
    const resultPenalty = result.penalty ?? "full";
    const resultPenaltyLabel = formatBanPenalty(resultPenalty);

    reportModeration("game-ban", `${resultPenalty === "chat-timeout" ? "Chat timeout" : "Game ban"} applied — ${durationLabel}`, [
      { name: "Player", value: label, inline: true },
      { name: "Game user", value: String(result.userId), inline: true },
      { name: "Penalty", value: resultPenaltyLabel, inline: true },
      { name: "Duration", value: durationLabel, inline: true },
      ...(reason ? [{ name: "Reason", value: reason }] : []),
      { name: "By", value: interactionActorLabel(interaction) },
      ...(result.sessionsClosed !== undefined
        ? [
            {
              name: "Sessions closed",
              value: String(result.sessionsClosed),
              inline: true,
            },
          ]
        : []),
    ]);

    const endsAt = result.expiresAt ? Date.parse(result.expiresAt) : NaN;
    const expiryText = Number.isFinite(endsAt) ? ` · expires <t:${Math.floor(endsAt / 1000)}:R>` : "";
    const effectText = resultPenalty === "chat-timeout"
      ? `${label} can still play, but cannot use in-game chat ${
        durationSeconds === null ? "until the timeout is lifted." : "until the timeout expires."
      }`
      : `${label} cannot sign in ${
        durationSeconds === null ? "until the ban is lifted." : "until the ban expires."
      }`;
    return interaction.editReply(
      v2(
        notice(
          resultPenalty === "chat-timeout" ? COLORS.warning : COLORS.danger,
          resultPenalty === "chat-timeout" ? "Chat timeout applied" : "Player banned from Dungeon Blitz",
          [
            effectText,
            `Game user **${result.userId}** · ${resultPenaltyLabel} · ${durationLabel}${expiryText}`,
            ...(resultPenalty === "full"
              ? ["Gold and Dragon Ore were removed, and learned ability ranks were halved on every character."]
              : []),
            ...(reason ? [`Reason: ${reason}`] : []),
            `-# ${resultPenalty === "chat-timeout" ? "Timed out" : "Banned"} by ${interactionActorLabel(interaction)}`,
          ],
        ),
      ),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[moderation] Ban failed:", error);
    reportModeration("game-ban-error", "Game ban failed", [
      { name: "Player", value: playerInput.slice(0, 200), inline: true },
      { name: "Penalty", value: formatBanPenalty(penaltyChoice), inline: true },
      { name: "Duration", value: durationLabel, inline: true },
      { name: "Error", value: message.slice(0, 1000) },
    ]);
    return interaction.editReply(v2(notice(COLORS.danger, "Ban failed", `The ban could not be applied: ${message}`)));
  }
}

export async function handleUnban(interaction: CommandInteraction) {
  if (!canManageGuild(interaction)) {
    return interaction.reply(v2(notice(COLORS.muted, "Not allowed", "You need the **Manage Server** permission to lift a game ban.")));
  }

  const playerInput = interaction.options.getString("player", true)!.trim();
  const reason = interaction.options.getString("reason", false)?.trim() || undefined;
  const actorId = interactionDiscordId(interaction);

  interaction.deferReply({ flags: 64 });
  try {
    const wallet = await resolveTarget(playerInput);
    if (!wallet || !wallet.gameUserId) {
      return interaction.editReply(v2(notice(COLORS.muted, "Nothing to do", `No Dungeon Blitz player matches **${playerInput.slice(0, 100)}**. Pick a character from the suggestions.`)));
    }
    const label = targetLabel(wallet);

    const result = await unbanGamePlayer({
      userId: wallet.gameUserId,
      unbannedByDiscordId: actorId,
    });
    const liftedPenalty = result.penalty;
    const liftedLabel = liftedPenalty ? formatBanPenalty(liftedPenalty) : "game penalty";
    const title = liftedPenalty === "chat-timeout" ? "Chat timeout lifted" : "Game ban lifted";
    const effect = liftedPenalty === "chat-timeout"
      ? `${label} can use in-game chat again.`
      : `${label} can sign in to Dungeon Blitz again.`;

    reportModeration("game-unban", title, [
      { name: "Player", value: label, inline: true },
      { name: "Game user", value: String(result.userId), inline: true },
      { name: "Penalty", value: liftedLabel, inline: true },
      ...(reason ? [{ name: "Reason", value: reason }] : []),
      { name: "By", value: interactionActorLabel(interaction) },
    ]);

    return interaction.editReply(
      v2(
        notice(COLORS.success, title, [
          effect,
          `Game user **${result.userId}** · ${liftedLabel}`,
          ...(reason ? [`Reason: ${reason}`] : []),
          `-# Lifted by ${interactionActorLabel(interaction)}`,
        ]),
      ),
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error("[moderation] Unban failed:", error);
    reportModeration("game-unban-error", "Game unban failed", [
      { name: "Player", value: playerInput.slice(0, 200), inline: true },
      { name: "Error", value: message.slice(0, 1000) },
    ]);
    return interaction.editReply(v2(notice(COLORS.danger, "Unban failed", `The ban could not be lifted: ${message}`)));
  }
}

/** Autocomplete for the `player` option of `/admin ban` and `/admin unban`. */
export async function handleModerationAutocomplete(
  autocomplete: AutocompleteContext,
) {
  const focused = autocomplete.getFocusedOption();
  if (!focused || focused.name !== "player") {
    autocomplete.respond([]);
    return;
  }

  try {
    const wallets = await searchModerationTargets(String(focused.value ?? ""));
    autocomplete.respond(
      wallets.map((wallet) => ({
        name: formatCharacterLabel(wallet),
        value: wallet.selector,
      })),
    );
  } catch (error) {
    console.error("[moderation] Autocomplete failed:", error);
    autocomplete.respond([]);
  }
}
