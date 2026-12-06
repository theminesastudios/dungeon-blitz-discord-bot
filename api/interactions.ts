import { createBot } from "mini-interactions";
import { InteractionResponseType, InteractionType, type APIInteraction } from "discord-api-types/v10";
import { errorMessage, logError, logInfo, startTimer } from "../src/utils/logger.js";

import {
  serverCommand,
  serverBranchSelectComponent,
  serverRestartComponent,
  serverRefreshComponent,
  serverCancelComponent,
} from "../src/commands/server.js";
import {
  accountCommand,
  accountComponents,
  accountModals,
} from "../src/commands/account.js";
import { playerCommand, handlePlayerAutocomplete } from "../src/commands/player.js";
import { adminCommand, handleAdminAutocomplete } from "../src/commands/admin.js";
import { profileBackButton, profileInspectSelect } from "../src/commands/profile.js";
import { authorizeCommand } from "../src/commands/authorize.js";
import {
  packsCommand,
  packsBuyComponent,
  packsSelectComponent,
  packsCharacterSelectComponent,
  packsHistoryComponent,
} from "../src/commands/packs.js";
import { feedbackCommand, feedbackModal } from "../src/commands/feedback.js";
import { diagnoseCommand } from "../src/commands/diagnose.js";
import { envCommand } from "../src/commands/env.js";
import { mailboxCommand, mailboxModalHandler } from "../src/commands/mailbox.js";
import {
  grantAmountModal,
  grantCategorySelect,
  grantCharacterSelect,
  grantItemSelect,
  grantOperationButtons,
  grantStartButton,
  grantUserSelect,
} from "../src/commands/grant.js";
import { lobbyCommand } from "../src/commands/lobby.js";
import { dailyCommand } from "../src/commands/daily.js";
/**
 * The public set: registered globally, so every guild the bot is added to gets
 * them (issue #60). Kept to what a player in any server needs: their account
 * link, a player's card, the daily reward, and linking the game's chats into
 * their own server. Anything on the game itself — bans, deploys, `.env`, logs,
 * the staff toolbox — stays on the community guild below, because
 * `default_member_permissions` Administrator would otherwise hand every guild
 * the bot joins an admin's own members as game operators.
 */
const publicCommandModules = [
  accountCommand,
  playerCommand,
  dailyCommand,
  lobbyCommand,
];

/**
 * Player commands offered on the community guild (DISCORD_GUILD_ID) only: the
 * shop (its Booster pack is tied to that guild anyway), Social SDK
 * authorization and feedback into the private tracker.
 */
const communityCommandModules = [
  authorizeCommand,
  packsCommand,
  feedbackCommand,
];

/** The staff set: registered on the community guild (DISCORD_GUILD_ID) only. */
const staffCommandModules = [
  serverCommand,
  adminCommand,
  diagnoseCommand,
  envCommand,
  mailboxCommand,
];

/** Everything registered on the community guild: its player commands and the staff set. */
const guildCommandModules = [
  ...communityCommandModules,
  ...staffCommandModules,
];

const commandModules = [
  ...publicCommandModules,
  ...guildCommandModules,
];

const componentModules = [
  ...accountComponents,
  packsBuyComponent,
  packsSelectComponent,
  packsCharacterSelectComponent,
  packsHistoryComponent,
  grantUserSelect,
  grantCharacterSelect,
  grantCategorySelect,
  grantItemSelect,
  grantOperationButtons,
  grantStartButton,
  profileInspectSelect,
  profileBackButton,
  serverBranchSelectComponent,
  serverRestartComponent,
  serverRefreshComponent,
  serverCancelComponent,
];

const modalModules = [
  ...accountModals,
  grantAmountModal,
  feedbackModal,
  mailboxModalHandler,
];


/**
 * Command payloads for registration (see scripts/register.ts): the public set
 * goes to Discord's global endpoint, the community and staff sets to the
 * community guild's.
 */
export const publicCommandData = publicCommandModules.map((command) =>
  command.data.toJSON(),
);
export const guildCommandData = guildCommandModules.map((command) =>
  command.data.toJSON(),
);
export const commandData = [...publicCommandData, ...guildCommandData];

function interactionLabel(interaction: APIInteraction): {
  kind: string;
  name: string;
} {
  if (interaction.type === InteractionType.ApplicationCommand) {
    return { kind: "command", name: interaction.data.name };
  }
  if (interaction.type === InteractionType.MessageComponent) {
    return { kind: "component", name: interaction.data.custom_id };
  }
  if (interaction.type === InteractionType.ModalSubmit) {
    return { kind: "modal", name: interaction.data.custom_id };
  }
  if (interaction.type === InteractionType.ApplicationCommandAutocomplete) {
    return { kind: "autocomplete", name: interaction.data.name };
  }
  return { kind: "unknown", name: "unknown" };
}

function interactionUserId(interaction: APIInteraction): string {
  const member = (interaction as { member?: { user?: { id?: string } } | null }).member;
  const user = (interaction as { user?: { id?: string } | null }).user;
  return String(member?.user?.id ?? user?.id ?? "").trim();
}

function interactionGuildId(interaction: APIInteraction): string {
  return String((interaction as { guild_id?: string }).guild_id ?? "").trim();
}

function isDeferredResponse(response: unknown): boolean {
  return (
    typeof response === "object" &&
    response !== null &&
    "type" in response &&
    (response.type === InteractionResponseType.DeferredChannelMessageWithSource ||
      response.type === InteractionResponseType.DeferredMessageUpdate)
  );
}

export const bot = createBot({
  // workerd's native fetch throws Illegal invocation when mini-interactions calls
  // its stored reference as a DiscordRestClient method; the closure discards that receiver.
  fetchImplementation: (input, init) => fetch(input, init),
});

bot.use(async (interaction, _ctx, next) => {
  const elapsed = startTimer();
  const label = interactionLabel(interaction);
  const fields = {
    kind: label.kind,
    name: label.name,
    user: interactionUserId(interaction),
    guild: interactionGuildId(interaction),
  };

  try {
    const response = await next();
    logInfo("interactions", "handled", {
      ...fields,
      state: isDeferredResponse(response) ? "deferred" : "ok",
      ms: elapsed(),
    });
    return response;
  } catch (error) {
    logError("interactions", "failed", {
      ...fields,
      state: "failed",
      ms: elapsed(),
      error: errorMessage(error),
    });
    throw error;
  }
});

// Modals can carry state in their custom id too (`account:rename:<character>`).
// mini-interactions 0.17 matches modal ids exactly, so a dynamic modal is bound
// under its incoming id just before dispatch; the handler still sees the original id.
bot.use((interaction, _ctx, next) => {
  if (interaction.type === InteractionType.ModalSubmit) {
    const customId = interaction.data.custom_id;
    for (const module of modalModules) {
      if (module.customId.endsWith("*") && customId.startsWith(module.customId.slice(0, -1))) {
        bot.modal(customId, module.handler);
        break;
      }
    }
  }
  return next();
});

bot.modules({
  commands: commandModules,
  components: componentModules,
  modals: modalModules,
});
bot.autocomplete("admin", handleAdminAutocomplete);
bot.autocomplete("player", handlePlayerAutocomplete);

export default bot.fetch;
