import {
	CommandBuilder,
	FileUploadBuilder,
	InteractionFlags,
	LabelBuilder,
	ModalBuilder,
	RadioBuilder,
	TextInputBuilder,
	TextInputStyle,
} from "mini-interactions";
import type { CommandInteraction, ModalSubmitInteraction } from "mini-interactions";
import type { APIAttachment } from "discord-api-types/v10";
import {
	createFeedbackIssue,
	getInstallationToken,
	getIssueRepo,
	getReportCooldownRemainingMs,
	recordFeedback,
} from "../utils/githubIssues.js";
import {
	buildIssueBody,
	DEFAULT_ATTACHMENT_LIMIT_BYTES,
	getFeedbackTracker,
	normalizeIssueTitle,
	type FeedbackContext,
	type FeedbackType,
	type IssueFailureReason,
	type ReportAttachment,
} from "../utils/feedbackShared.js";
import { archiveAttachments, MAX_ATTACHMENT_BYTES } from "../utils/bugAttachments.js";
import { uploadLinearAttachments } from "../utils/linearAttachments.js";
import { createLinearAttachmentLinks, createLinearFeedbackIssue, getLinearConfig } from "../utils/linearIssues.js";
import { interactionDiscordId, interactionUsername } from "../utils/discordInteractions.js";
import { errorMessage, logError, logWarn } from "../utils/logger.js";

const FEEDBACK_MODAL_ID = "feedback:modal";
const TYPE_INPUT_ID = "feedback:type";
const TITLE_INPUT_ID = "feedback:title";
const DESCRIPTION_INPUT_ID = "feedback:description";
const STEPS_INPUT_ID = "feedback:steps";
const UPLOAD_INPUT_ID = "feedback:screenshots";

const MIN_TITLE_LENGTH = 4;
const MAX_DESCRIPTION_LENGTH = 2000;
const MIN_DESCRIPTION_LENGTH = 10;

/** Discord's own cap for a file upload component is 10; three is enough for one report. */
const MAX_ATTACHMENTS = 3;

const EPHEMERAL = InteractionFlags.Ephemeral;

/* ------------------------------------------------------------------
 * Pure helpers
 *
 * Exported for tests: none of these touch the network, so the rules that
 * shape a report can be asserted directly.
 * ------------------------------------------------------------------ */

/** Human-facing wait, rounded up so "0 minutes left" never reads as a block. */
export function formatCooldownRemaining(ms: number): string {
	const totalMinutes = Math.max(1, Math.ceil(ms / 60_000));
	if (totalMinutes < 60) {
		return `${totalMinutes} minute${totalMinutes === 1 ? "" : "s"}`;
	}
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	const hourPart = `${hours} hour${hours === 1 ? "" : "s"}`;
	return minutes > 0 ? `${hourPart} ${minutes} minute${minutes === 1 ? "" : "s"}` : hourPart;
}

/**
 * Validates the modal fields. Returns the field error for the player, or `null` when
 * the report is good to file.
 */
export function normalizeFeedbackType(value: string | undefined): FeedbackType | null {
	const normalized = value?.trim().toLowerCase();
	return normalized === "bug" || normalized === "feature" ? normalized : null;
}

export function validateFeedbackInput(input: {
	type: FeedbackType | null;
	title: string;
	description: string;
}): string | null {
	if (!input.type) {
		return "Choose whether this is a bug report or a feature request.";
	}
	const title = input.title.trim();
	if (title.length < MIN_TITLE_LENGTH) {
		return `Give it a title of at least ${MIN_TITLE_LENGTH} characters.`;
	}
	const description = input.description.trim();
	if (description.length < MIN_DESCRIPTION_LENGTH) {
		return `Please describe it in at least ${MIN_DESCRIPTION_LENGTH} characters.`;
	}
	return null;
}

/**
 * Turns a GitHub failure into what the player is told. Operational causes are logged
 * separately, so the player never sees a token or a repository name.
 */
export function describeFailure(reason: IssueFailureReason): string {
	switch (reason) {
		case "not-configured":
			return "Feedback is not set up on the bot right now. Please tell an admin.";
		case "unauthorized":
		case "forbidden":
		case "not-found":
			return "The bot could not reach the feedback tracker. Please tell an admin.";
		case "rate-limited":
			return "The feedback tracker is busy right now. Please try again in a few minutes.";
		default:
			return "Something went wrong reaching the feedback tracker. Please try again shortly.";
	}
}

/**
 * Whether the modal offers a screenshot upload.
 *
 * `FileUpload` is component type 19, which is new enough that a Discord client
 * that does not understand it rejects the whole modal — taking the working
 * text-only flow down with it. So the component is behind a flag that defaults
 * on: if the modal ever fails to open, set `FEEDBACK_ALLOW_UPLOADS=false` and
 * redeploy, and feedback works again without a code change.
 */
export function uploadsAllowed(): boolean {
	const raw = (process.env.FEEDBACK_ALLOW_UPLOADS ?? process.env.BUG_REPORT_ALLOW_UPLOADS)?.trim().toLowerCase();
	if (!raw) return true;
	return raw !== "false" && raw !== "0" && raw !== "no" && raw !== "off";
}

/**
 * Turns the attachment snowflakes Discord submits into links the issue body can
 * render. Each id is looked up in the interaction's resolved attachments rather
 * than trusted on its own: the id alone carries no filename, and an unrecognised
 * id is dropped rather than turned into a link we cannot vouch for.
 *
 * The URL is Discord's own `url`, signature and all, and never a path rebuilt
 * from the channel, id and filename: the bare path answers 404. Even signed, a
 * modal upload sits under `ephemeral-attachments/` and expires within about a
 * day, so this URL is only where the bot downloads the file from — the submit
 * handler then copies it into the tracker (`archiveAttachments`) and the issue
 * links that copy instead.
 */
export function resolveUploadedAttachments(input: {
	attachmentIds: string[];
	resolved: Record<string, APIAttachment> | undefined;
}): ReportAttachment[] {
	const attachments: ReportAttachment[] = [];

	// Bounded independently of the modal's own max_values, in case a client sends more.
	for (const id of input.attachmentIds.slice(0, MAX_ATTACHMENTS)) {
		const resolved = input.resolved?.[id];
		if (!resolved) continue;

		const url = resolved.url?.trim();
		// Only HTTPS reaches the body, so a url that is missing or not HTTPS is dropped
		// here rather than rendered into a ticket staff read.
		if (!url || !url.startsWith("https://")) continue;

		const filename = resolved.filename?.trim() || `attachment-${id}`;
		attachments.push({
			url,
			filename,
			isImage: (resolved.content_type ?? "").startsWith("image/"),
			...(resolved.content_type ? { contentType: resolved.content_type } : {}),
			...(typeof resolved.size === "number" ? { size: resolved.size } : {}),
		});
	}

	return attachments;
}

/* ------------------------------------------------------------------
 * Modal
 * ------------------------------------------------------------------ */

/** Active per-file cap shown in the modal and enforced by the selected tracker. */
export function feedbackAttachmentLimitBytes(env: NodeJS.ProcessEnv = process.env): number {
	return getFeedbackTracker(env) === "linear"
		? (getLinearConfig(env)?.maxAttachmentBytes ?? DEFAULT_ATTACHMENT_LIMIT_BYTES)
		: MAX_ATTACHMENT_BYTES;
}

export function buildFeedbackModal() {
	const labels = [
		new LabelBuilder()
			.setLabel("What are you sending?")
			.setDescription("Choose whether this is a bug report or a feature request.")
			.setComponent(
				new RadioBuilder()
					.setCustomId(TYPE_INPUT_ID)
					.setRequired(true)
					.addOptions(
						{
							label: "Bug",
							value: "bug",
							description: "Something is broken or behaving incorrectly.",
							default: true,
						},
						{
							label: "Feature",
							value: "feature",
							description: "Suggest something new or an improvement.",
						},
					),
			),
		new LabelBuilder()
			.setLabel("Summary")
			.setDescription("A short title for the report or request.")
			.setComponent(
				new TextInputBuilder()
					.setCustomId(TITLE_INPUT_ID)
					.setStyle(TextInputStyle.Short)
					.setMinLength(MIN_TITLE_LENGTH)
					.setMaxLength(120)
					.setRequired(true),
			),
		new LabelBuilder()
			.setLabel("Details")
			.setDescription("What happened, or what would you like added or changed?")
			.setComponent(
				new TextInputBuilder()
					.setCustomId(DESCRIPTION_INPUT_ID)
					.setStyle(TextInputStyle.Paragraph)
					.setMinLength(MIN_DESCRIPTION_LENGTH)
					.setMaxLength(MAX_DESCRIPTION_LENGTH)
					.setRequired(true),
			),
		new LabelBuilder()
			.setLabel("Steps or use case (optional)")
			.setDescription("For a bug, what triggers it? For a feature, how would it be used?")
			.setComponent(
				new TextInputBuilder()
					.setCustomId(STEPS_INPUT_ID)
					.setStyle(TextInputStyle.Paragraph)
					.setMaxLength(MAX_DESCRIPTION_LENGTH)
					.setRequired(false),
			),
	];

	if (uploadsAllowed()) {
		labels.push(
			new LabelBuilder()
				.setLabel("Screenshot or video (optional)")
				.setDescription(
					`Up to ${MAX_ATTACHMENTS} files, ${feedbackAttachmentLimitBytes() / (1024 * 1024)} MB each. Attached to the feedback.`,
				)
				.setComponent(
					new FileUploadBuilder()
						.setCustomId(UPLOAD_INPUT_ID)
						.setMinValues(0)
						.setMaxValues(MAX_ATTACHMENTS)
						.setRequired(false),
				),
		);
	}

	return new ModalBuilder()
		.setCustomId(FEEDBACK_MODAL_ID)
		.setTitle("Send feedback")
		.addComponents(...labels);
}

/** Discord/technical context carried into the tracker when it exists on the interaction. */
export function feedbackContextFromInteraction(interaction: ModalSubmitInteraction): FeedbackContext {
	const raw = interaction as ModalSubmitInteraction & {
		guild_id?: string | null;
		channel_id?: string | null;
		message?: { id?: string } | null;
	};
	return {
		...(raw.guild_id ? { guildId: String(raw.guild_id) } : {}),
		...(raw.channel_id ? { channelId: String(raw.channel_id) } : {}),
		...(raw.message?.id ? { messageId: String(raw.message.id) } : {}),
		...(process.env.FEEDBACK_GAME_VERSION?.trim()
			? { gameVersion: process.env.FEEDBACK_GAME_VERSION.trim() }
			: {}),
		...(process.env.FEEDBACK_GAME_PLATFORM?.trim()
			? { platform: process.env.FEEDBACK_GAME_PLATFORM.trim() }
			: {}),
	};
}

/* ------------------------------------------------------------------
 * Command + modal handlers
 * ------------------------------------------------------------------ */

async function handleFeedback(interaction: CommandInteraction) {
	// The modal must be the first response, so it cannot wait for MongoDB: a slow
	// cooldown lookup would otherwise spend Discord's three-second interaction budget
	// before the form even opens. Submission still enforces the cooldown.
	return interaction.showModal(buildFeedbackModal());
}

async function handleFeedbackSubmit(interaction: ModalSubmitInteraction) {
	const feedbackType = normalizeFeedbackType(interaction.getRadioGroupValue(TYPE_INPUT_ID));
	const title = interaction.getTextFieldValue(TITLE_INPUT_ID) ?? "";
	const description = interaction.getTextFieldValue(DESCRIPTION_INPUT_ID) ?? "";
	const steps = interaction.getTextFieldValue(STEPS_INPUT_ID) ?? "";

	if (!feedbackType) {
		return interaction.reply({
			content: "Choose whether this is a bug report or a feature request.",
			flags: EPHEMERAL,
		});
	}

	const problem = validateFeedbackInput({ type: feedbackType, title, description });
	if (problem) {
		return interaction.reply({ content: problem, flags: EPHEMERAL });
	}

	const discordId = interactionDiscordId(interaction);
	if (!discordId) {
		return interaction.reply({
			content: "Your Discord account could not be verified.",
			flags: EPHEMERAL,
		});
	}

	// Acknowledge before the first await: mini-interactions can only use its
	// deferred/background path when this is captured synchronously, and Discord's
	// initial-response budget is three seconds.
	interaction.deferReply({ flags: EPHEMERAL });

	// Authoritative cooldown check: the form may have been open for a long time.
	const remaining = await getReportCooldownRemainingMs(discordId);
	if (remaining > 0) {
		return interaction.editReply({
			content: `You can send more feedback in ${formatCooldownRemaining(remaining)}.`,
		});
	}

	const username = interactionUsername(interaction);

	const uploads = resolveUploadedAttachments({
		attachmentIds: interaction.getFileUploadValues(UPLOAD_INPUT_ID),
		resolved: interaction.data.resolved?.attachments,
	});

	try {
		// Discord's copy of a modal upload expires within a day, so it is copied into
		// the active tracker before the issue is written. Linear is the default;
		// FEEDBACK_TRACKER=github keeps the old repository-archive rollback path.
		const tracker = getFeedbackTracker();
		const attachmentLimitBytes = feedbackAttachmentLimitBytes();
		let attachments = uploads;
		let tooLarge: string[] = [];
		let uploadFailed: string[] = [];
		if (uploads.length > 0) {
			if (tracker === "linear") {
				const archived = await uploadLinearAttachments({ attachments: uploads });
				attachments = archived.attachments;
				tooLarge = archived.tooLarge;
				uploadFailed = archived.failed;
			} else {
				const auth = await getInstallationToken();
				if (auth.ok) {
					const { owner, repo } = getIssueRepo();
					const archived = await archiveAttachments({
						attachments: uploads,
						token: auth.token,
						owner,
						repo,
						discordId,
					});
					attachments = archived.attachments;
					tooLarge = archived.tooLarge;
					uploadFailed = archived.failed;
				}
			}
		}

		const issueTitle = normalizeIssueTitle(title);
		const body = buildIssueBody({
			type: feedbackType,
			reporterId: discordId,
			reporterUsername: username || null,
			description: description.trim(),
			steps: steps.trim(),
			attachments,
			context: feedbackContextFromInteraction(interaction),
			attachmentLimitBytes,
		});
		const result =
			tracker === "linear"
				? await createLinearFeedbackIssue({ type: feedbackType, title: issueTitle, body })
				: await createFeedbackIssue({ type: feedbackType, title: issueTitle, body });

		if (result.ok && tracker === "linear" && result.id) {
			const uploaded = attachments.filter((attachment) => attachment.archived);
			if (uploaded.length > 0) {
				await createLinearAttachmentLinks({ issueId: result.id, attachments: uploaded });
			}
		}

		if (!result.ok) {
			// not-configured and a permission failure are operator problems, not player
			// problems, so they get a log line and nothing is echoed back to Discord.
			if (result.reason === "not-configured" || result.reason === "forbidden" || result.reason === "not-found") {
				logError("feedback", "Could not file feedback", {
					reason: result.reason,
					detail: result.detail,
				});
			} else {
				logWarn("feedback", "Feedback could not be filed", {
					reason: result.reason,
					detail: result.detail,
				});
			}
			return interaction.editReply({ content: describeFailure(result.reason) });
		}

		await recordFeedback(discordId, {
			type: feedbackType,
			number: result.number,
			url: result.url,
			title: issueTitle,
		});

		// The identifier rather than the URL: neither tracker is a player-facing surface.
		const issueRef = result.identifier || `#${result.number}`;
		const limitMb = attachmentLimitBytes / (1024 * 1024);
		const sizeNote =
			tooLarge.length > 0
				? `\n-# ${tooLarge.join(", ")} ${tooLarge.length === 1 ? "was" : "were"} over ${limitMb} MB and could not be kept. Trim or compress it and post it when you follow up.`
				: "";
		const failedNote =
			uploadFailed.length > 0
				? `\n-# ${uploadFailed.join(", ")} could not be uploaded after retrying; the ticket keeps temporary Discord links instead.`
				: "";
		return interaction.editReply({
			content: `Thanks — logged as **${issueRef}**. The team will take a look. Quote that reference if you follow up.${sizeNote}${failedNote}`,
		});
	} catch (error) {
		logError("feedback", "Unexpected failure while filing feedback", {
			error: errorMessage(error),
		});
		return interaction.editReply({ content: describeFailure("unavailable") });
	}
}

export const feedbackCommand = {
	// Registered on the community guild only (scripts/register.ts), so it is not
	// offered in DMs. The cooldown is keyed by Discord ID, not by channel.
	data: new CommandBuilder()
		.setName("feedback")
		.setDescription("Report a bug or request a feature"),
	handler: (interaction: CommandInteraction) => handleFeedback(interaction),
};

export const feedbackModal = {
	customId: FEEDBACK_MODAL_ID,
	handler: (interaction: ModalSubmitInteraction) => handleFeedbackSubmit(interaction),
};
