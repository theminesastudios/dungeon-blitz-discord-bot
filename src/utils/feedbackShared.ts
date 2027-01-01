/** Shared report shaping used by both feedback tracker backends. */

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
	| { ok: true; number: number; url: string; id?: string; identifier?: string }
	| { ok: false; reason: IssueFailureReason; detail: string };

export const DEFAULT_ATTACHMENT_LIMIT_BYTES = 10 * 1024 * 1024;

/** Total issue-title budget. GitHub's own cap is 256; keep the Linear title short too. */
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
 * `url` starts as Discord's signed CDN URL and is replaced with the tracker's
 * permanent copy when archiving succeeds. When that copy could not be made,
 * `archived` is false so the body can warn that the Discord link expires.
 */
export type ReportAttachment = {
	url: string;
	filename: string;
	isImage: boolean;
	/** MIME type Discord reported; Linear needs it for the signed upload. */
	contentType?: string;
	/** Bytes, when Discord or the download reported it. */
	size?: number;
	/** True once the file lives in the tracker; undefined when never attempted. */
	archived?: boolean;
	/** Set when the file was refused for being over the size cap. */
	tooLarge?: boolean;
};

export type FeedbackContext = {
	guildId?: string;
	channelId?: string;
	messageId?: string;
	gameVersion?: string;
	platform?: string;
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
	const mb = (bytes / (1024 * 1024)).toFixed(1);
	return `${mb.endsWith(".0") ? mb.slice(0, -2) : mb} MB`;
}

/** Discord channel and message links. DMs use `@me` in place of a guild id. */
export function discordChannelLink(guildId: string | undefined, channelId: string): string {
	const guild = guildId?.trim() || "@me";
	return `https://discord.com/channels/${encodeURIComponent(guild)}/${encodeURIComponent(channelId)}`;
}

export function discordMessageLink(input: { guildId?: string; channelId: string; messageId: string }): string {
	return `${discordChannelLink(input.guildId, input.channelId)}/${encodeURIComponent(input.messageId)}`;
}

/**
 * Images render inline; anything else (a video, a log, a save) stays a plain link.
 *
 * The destination is wrapped in angle brackets — the CommonMark form for a URL
 * that may contain parentheses. `encodeURIComponent` leaves `(` and `)` alone,
 * so without this a file named `a)b.png` closes the link early and the tracker
 * renders the whole thing as broken Markdown.
 */
function renderAttachment(attachment: ReportAttachment, attachmentLimitBytes: number): string {
	const name = escapeMarkdownLabel(attachment.filename.trim() || "attachment");
	const url = `<${attachment.url}>`;
	const size = typeof attachment.size === "number" && attachment.size > 0 ? ` (${formatSize(attachment.size)})` : "";

	let note = "";
	if (attachment.archived === false) {
		note = attachment.tooLarge
			? ` — over the ${formatSize(attachmentLimitBytes)} limit, so it was not saved; this Discord link expires within a day`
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
	context?: FeedbackContext;
	attachmentLimitBytes?: number;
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
	const contextLines: string[] = [];
	const channelId = input.context?.channelId?.trim();
	if (channelId) {
		contextLines.push(`Discord channel: ${discordChannelLink(input.context?.guildId, channelId)}`);
	}
	const messageId = input.context?.messageId?.trim();
	if (channelId && messageId) {
		contextLines.push(
			`Discord message: ${discordMessageLink({ guildId: input.context?.guildId, channelId, messageId })}`,
		);
	}
	const gameVersion = input.context?.gameVersion?.trim();
	if (gameVersion) contextLines.push(`Game version: ${gameVersion}`);
	const platform = input.context?.platform?.trim();
	if (platform) contextLines.push(`Platform: ${platform}`);

	return [
		`Type: ${input.type === "feature" ? "Feature" : "Bug"}`,
		`Reported by ${reporter}`,
		...contextLines,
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
			? [
					"",
					"## Attachments",
					...attachments.map((attachment) =>
						renderAttachment(attachment, input.attachmentLimitBytes ?? DEFAULT_ATTACHMENT_LIMIT_BYTES),
					),
					"",
				]
			: [""]),
	].join("\n");
}

export type FeedbackTracker = "linear" | "github";

/**
 * Active feedback tracker. Linear is the default; `FEEDBACK_TRACKER=github` is
 * the rollback escape hatch while its credentials and implementation remain in place.
 */
export function getFeedbackTracker(env: NodeJS.ProcessEnv = process.env): FeedbackTracker {
	return env.FEEDBACK_TRACKER?.trim().toLowerCase() === "github" ? "github" : "linear";
}
