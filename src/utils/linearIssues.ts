import { errorMessage, logWarn } from "./logger.js";
import {
	DEFAULT_ATTACHMENT_LIMIT_BYTES,
	type CreateIssueResult,
	type FeedbackType,
	type IssueFailureReason,
	type ReportAttachment,
} from "./feedbackShared.js";

/**
 * Linear feedback backend.
 *
 * Personal API keys authenticate as `Authorization: <key>` (no Bearer prefix).
 * Issue creation carries a client-generated UUID, so a retry after a network
 * timeout cannot intentionally mint a second copy of the same player report.
 */

const LINEAR_GRAPHQL_URL = "https://api.linear.app/graphql";
const LINEAR_REQUEST_TIMEOUT_MS = 8_000;
const LINEAR_RETRY_ATTEMPTS = 3;
const LINEAR_RETRY_BASE_DELAY_MS = 120;

export type LinearConfig = {
	apiKey: string;
	teamId: string;
	triageStateId: string;
	maxAttachmentBytes: number;
};

export function getLinearConfig(env: NodeJS.ProcessEnv = process.env): LinearConfig | null {
	const apiKey = env.LINEAR_API_KEY?.trim();
	const teamId = env.LINEAR_TEAM_ID?.trim();
	const triageStateId = env.LINEAR_TRIAGE_STATE_ID?.trim();
	if (!apiKey || !teamId || !triageStateId) return null;

	const rawLimit = Number(env.LINEAR_MAX_ATTACHMENT_BYTES ?? "");
	return {
		apiKey,
		teamId,
		triageStateId,
		maxAttachmentBytes:
			Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : DEFAULT_ATTACHMENT_LIMIT_BYTES,
	};
}

export function linearMissingConfigDetail(env: NodeJS.ProcessEnv = process.env): string {
	const missing = ["LINEAR_API_KEY", "LINEAR_TEAM_ID", "LINEAR_TRIAGE_STATE_ID"].filter(
		(key) => !env[key]?.trim(),
	);
	return `${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} required for Linear feedback.`;
}

export class LinearApiError extends Error {
	constructor(
		message: string,
		readonly status: number | null,
		readonly graphQLErrors: unknown[] = [],
	) {
		super(message);
	}
}

function linearErrorDetail(errors: unknown[]): string {
	const messages = errors
		.map((error) =>
			error && typeof error === "object" && "message" in error ? String((error as { message?: unknown }).message ?? "") : "",
		)
		.filter(Boolean);
	return messages.join("; ") || "Linear returned a GraphQL error.";
}

function isRetriableLinearError(error: unknown): boolean {
	if (error instanceof LinearApiError) {
		if (error.status === null) return true;
		return error.status === 429 || error.status >= 500;
	}
	// fetch throws before a status exists for DNS, TLS, socket and timeout failures.
	return true;
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/** One GraphQL call. HTTP errors and a GraphQL `errors` array both throw. */
export async function linearGraphql<T>(
	config: Pick<LinearConfig, "apiKey">,
	query: string,
	variables: Record<string, unknown>,
): Promise<T> {
	let response: Response;
	try {
		response = await fetch(LINEAR_GRAPHQL_URL, {
			method: "POST",
			headers: {
				Authorization: config.apiKey,
				"Content-Type": "application/json",
				"User-Agent": "dungeon-blitz-discord-bot",
			},
			body: JSON.stringify({ query, variables }),
			signal: AbortSignal.timeout(LINEAR_REQUEST_TIMEOUT_MS),
		});
	} catch (error) {
		throw new LinearApiError(errorMessage(error), null);
	}

	const text = await response.text();
	let payload: { data?: T; errors?: unknown[] } = {};
	if (text) {
		try {
			payload = JSON.parse(text) as { data?: T; errors?: unknown[] };
		} catch {
			throw new LinearApiError(`Linear returned a non-JSON response (${response.status}).`, response.status);
		}
	}
	if (!response.ok) {
		throw new LinearApiError(
			payload.errors?.length ? linearErrorDetail(payload.errors) : `Linear answered HTTP ${response.status}.`,
			response.status,
			payload.errors ?? [],
		);
	}
	if (payload.errors?.length) {
		throw new LinearApiError(linearErrorDetail(payload.errors), response.status, payload.errors);
	}
	if (payload.data === undefined) {
		throw new LinearApiError("Linear returned no data.", response.status);
	}
	return payload.data;
}

/**
 * Retries transient API failures. Mutations that can create objects must use a
 * stable client-generated id across attempts; issueCreate does exactly that.
 */
export async function linearGraphqlRetried<T>(
	config: Pick<LinearConfig, "apiKey">,
	query: string,
	variables: Record<string, unknown>,
): Promise<T> {
	let lastError: unknown;
	for (let attempt = 0; attempt < LINEAR_RETRY_ATTEMPTS; attempt += 1) {
		try {
			return await linearGraphql<T>(config, query, variables);
		} catch (error) {
			lastError = error;
			if (!isRetriableLinearError(error) || attempt === LINEAR_RETRY_ATTEMPTS - 1) break;
			await sleep(LINEAR_RETRY_BASE_DELAY_MS * 2 ** attempt);
		}
	}
	throw lastError;
}

export function linearFailureReason(error: unknown): IssueFailureReason {
	if (error instanceof LinearApiError) {
		if (error.status === 401) return "unauthorized";
		if (error.status === 403) return "forbidden";
		if (error.status === 404) return "not-found";
		if (error.status === 429) return "rate-limited";
		if (error.status === 400) return "invalid";
	}
	return "unavailable";
}

type LinearLabel = { id: string; name: string; isGroup?: boolean };

type TeamLabelsData = {
	issueLabels?: { nodes?: LinearLabel[] };
};

// Workspace labels (`team: null`) and labels scoped to this team are both valid
// on its issues; asking only team.labels would miss the workspace-wide Bug label.
const TEAM_LABELS_QUERY = `
query FeedbackLabels($teamId: ID!) {
  issueLabels(
    first: 250
    filter: { or: [{ team: { id: { eq: $teamId } } }, { team: { null: true } }] }
  ) {
    nodes { id name isGroup }
  }
}`;

const LABEL_CREATE_MUTATION = `
mutation FeedbackLabelCreate($input: IssueLabelCreateInput!) {
  issueLabelCreate(input: $input) {
    success
    issueLabel { id name }
  }
}`;

function normalizeLabelName(name: string): string {
	return name.trim().toLowerCase();
}

/**
 * Maps the tracker's existing taxonomy onto Linear labels:
 * `from-discord`, plus `Bug` or `Feature` (`Feature Request` when that is the
 * workspace's existing name). Missing labels are created when the API key may
 * manage labels; a permission failure only drops the labels, never the report.
 */
export async function ensureLinearLabelIds(config: LinearConfig, type: FeedbackType): Promise<string[]> {
	const desired =
		type === "bug"
			? [{ canonical: "Bug", aliases: ["bug"] }, { canonical: "from-discord", aliases: ["from-discord"] }]
			: [
					{ canonical: "Feature", aliases: ["feature", "feature request"] },
					{ canonical: "from-discord", aliases: ["from-discord"] },
				];

	let labels: LinearLabel[] = [];
	try {
		const data = await linearGraphqlRetried<TeamLabelsData>(config, TEAM_LABELS_QUERY, { teamId: config.teamId });
		labels = data.issueLabels?.nodes ?? [];
	} catch (error) {
		logWarn("linearIssues", "Could not list Linear labels; filing without labels", {
			error: errorMessage(error),
		});
		return [];
	}

	const usable = labels.filter((label) => label.isGroup !== true);
	const ids: string[] = [];
	for (const target of desired) {
		const existing = usable.find((label) => target.aliases.includes(normalizeLabelName(label.name)));
		if (existing) {
			ids.push(existing.id);
			continue;
		}
		try {
			const created = await linearGraphqlRetried<{
				issueLabelCreate?: { success?: boolean; issueLabel?: { id?: string } | null };
			}>(config, LABEL_CREATE_MUTATION, {
				input: { id: randomUuid(), teamId: config.teamId, name: target.canonical },
			});
			const id = created.issueLabelCreate?.issueLabel?.id;
			if (created.issueLabelCreate?.success && id) ids.push(id);
		} catch (error) {
			logWarn("linearIssues", "Could not create Linear label; continuing without it", {
				label: target.canonical,
				error: errorMessage(error),
			});
		}
	}
	return ids;
}

function randomUuid(): string {
	if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
	// Node/workerd both provide crypto.randomUUID in supported runtimes; this is only
	// a type-level fallback for an unusual embedding and still produces UUID v4 shape.
	return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (char) => {
		const value = Math.floor(Math.random() * 16);
		return (char === "x" ? value : (value & 0x3) | 0x8).toString(16);
	});
}

const ISSUE_CREATE_MUTATION = `
mutation FeedbackIssueCreate($input: IssueCreateInput!) {
  issueCreate(input: $input) {
    success
    issue { id identifier number url title }
  }
}`;

const ISSUE_BY_ID_QUERY = `
query FeedbackIssueById($id: String!) {
  issue(id: $id) { id identifier number url title }
}`;

type LinearIssue = { id?: string; identifier?: string; number?: number; url?: string };

type IssueCreateData = {
	issueCreate?: {
		success?: boolean;
		issue?: LinearIssue | null;
	};
};

async function findCreatedIssue(
	config: LinearConfig,
	id: string,
): Promise<LinearIssue | null> {
	try {
		const data = await linearGraphqlRetried<{
			issue?: { id?: string; identifier?: string; number?: number; url?: string } | null;
		}>(config, ISSUE_BY_ID_QUERY, { id });
		return data.issue ?? null;
	} catch {
		return null;
	}
}

function issueResult(issue: { id?: string; identifier?: string; number?: number; url?: string }): CreateIssueResult {
	return {
		ok: true,
		id: issue.id ?? "",
		identifier: issue.identifier ?? "",
		number: typeof issue.number === "number" ? issue.number : 0,
		url: issue.url ?? "",
	};
}

/** Creates the Triage issue in Linear. Labels are best-effort; the report itself is not. */
export async function createLinearFeedbackIssue(input: {
	type: FeedbackType;
	title: string;
	body: string;
}): Promise<CreateIssueResult> {
	const config = getLinearConfig();
	if (!config) {
		return { ok: false, reason: "not-configured", detail: linearMissingConfigDetail() };
	}

	const labelIds = await ensureLinearLabelIds(config, input.type);
	const clientIssueId = randomUuid();
	const mutationInput: Record<string, unknown> = {
		id: clientIssueId,
		teamId: config.teamId,
		stateId: config.triageStateId,
		title: input.title,
		description: input.body,
		...(labelIds.length > 0 ? { labelIds } : {}),
	};

	try {
		const data = await linearGraphqlRetried<IssueCreateData>(config, ISSUE_CREATE_MUTATION, {
			input: mutationInput,
		});
		const issue = data.issueCreate?.issue;
		if (data.issueCreate?.success && issue?.id) return issueResult(issue);
		return {
			ok: false,
			reason: "unavailable",
			detail: "Linear issueCreate returned success=false or no issue.",
		};
	} catch (error) {
		// A timeout after Linear committed the mutation surfaces as a duplicate UUID on
		// retry. If the object now exists, that is the successful original create.
		const existing = await findCreatedIssue(config, clientIssueId);
		if (existing?.id) return issueResult(existing);
		return {
			ok: false,
			reason: linearFailureReason(error),
			detail: errorMessage(error),
		};
	}
}

const ATTACHMENT_CREATE_MUTATION = `
mutation FeedbackAttachmentCreate($input: AttachmentCreateInput!) {
  attachmentCreate(input: $input) {
    success
    attachment { id title url }
  }
}`;

/**
 * Connects already-uploaded Linear asset URLs to the issue. These links are a
 * convenience on top of the markdown body, so failures are logged and never
 * turn an already-filed report into a player-facing failure.
 */
export async function createLinearAttachmentLinks(input: {
	issueId: string;
	attachments: ReportAttachment[];
}): Promise<string[]> {
	const config = getLinearConfig();
	if (!config || !input.issueId) return input.attachments.map((attachment) => attachment.filename);
	const failed: string[] = [];
	for (const attachment of input.attachments) {
		try {
			const data = await linearGraphqlRetried<{
				attachmentCreate?: { success?: boolean; attachment?: { id?: string } | null };
			}>(config, ATTACHMENT_CREATE_MUTATION, {
				input: {
					issueId: input.issueId,
					title: attachment.filename,
					url: attachment.url,
					...(typeof attachment.size === "number" ? { subtitle: `${attachment.size} bytes` } : {}),
				},
			});
			if (!data.attachmentCreate?.success) failed.push(attachment.filename);
		} catch (error) {
			failed.push(attachment.filename);
			logWarn("linearIssues", "Could not attach uploaded file to Linear issue", {
				issueId: input.issueId,
				filename: attachment.filename,
				error: errorMessage(error),
			});
		}
	}
	return failed;
}
