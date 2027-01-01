import assert from "node:assert/strict";
import {
	createLinearAttachmentLinks,
	createLinearFeedbackIssue,
	ensureLinearLabelIds,
	getLinearConfig,
	linearMissingConfigDetail,
} from "../src/utils/linearIssues.js";
import { uploadLinearAttachments } from "../src/utils/linearAttachments.js";
import { buildIssueBody, getFeedbackTracker } from "../src/utils/feedbackShared.js";
import { feedbackAttachmentLimitBytes, feedbackModal } from "../src/commands/feedback.js";

const TEAM_ID = "11111111-1111-4111-8111-111111111111";
const STATE_ID = "22222222-2222-4222-8222-222222222222";
const ISSUE_ID = "33333333-3333-4333-8333-333333333333";
const CDN_IMAGE = "https://cdn.discordapp.com/ephemeral-attachments/1/2/shot.png?ex=1&is=2&hm=3";
const LINEAR_API = "https://api.linear.app/graphql";
const UPLOAD_URL = "https://linear-upload.test/signed-put";
const ASSET_URL = "https://linear-assets.test/shot.png";

const realFetch = globalThis.fetch;
const originalEnv = { ...process.env };

function restore() {
	globalThis.fetch = realFetch;
	for (const key of Object.keys(process.env)) {
		if (!(key in originalEnv)) delete process.env[key];
	}
	for (const [key, value] of Object.entries(originalEnv)) process.env[key] = value;
}

function configureLinear() {
	process.env.LINEAR_API_KEY = "lin_api_test";
	process.env.LINEAR_TEAM_ID = TEAM_ID;
	process.env.LINEAR_TRIAGE_STATE_ID = STATE_ID;
	delete process.env.LINEAR_MAX_ATTACHMENT_BYTES;
}

function clearLinear() {
	delete process.env.LINEAR_API_KEY;
	delete process.env.LINEAR_TEAM_ID;
	delete process.env.LINEAR_TRIAGE_STATE_ID;
	delete process.env.LINEAR_MAX_ATTACHMENT_BYTES;
}

type GraphqlCall = {
	query: string;
	variables: any;
	headers: Headers;
};

function asHeaders(value: unknown): Headers {
	return value instanceof Headers ? value : new Headers(value as Record<string, string>);
}

function jsonResponse(value: unknown, status = 200): Response {
	return new Response(JSON.stringify(value), {
		status,
		headers: { "content-type": "application/json" },
	});
}

function graphqlPayload(data: unknown): Response {
	return jsonResponse({ data });
}

/* ------------------------------------------------------------------
 * Configuration and tracker selection
 * ------------------------------------------------------------------ */

clearLinear();
assert.equal(getLinearConfig(), null, "all three Linear settings are required");
assert.match(linearMissingConfigDetail(), /LINEAR_API_KEY/);
assert.equal(getFeedbackTracker(), "linear", "Linear is the default tracker");
process.env.FEEDBACK_TRACKER = "github";
assert.equal(getFeedbackTracker(), "github", "the GitHub rollback flag is honoured");
delete process.env.FEEDBACK_TRACKER;

configureLinear();
assert.deepEqual(getLinearConfig(), {
	apiKey: "lin_api_test",
	teamId: TEAM_ID,
	triageStateId: STATE_ID,
	maxAttachmentBytes: 10 * 1024 * 1024,
});
process.env.LINEAR_MAX_ATTACHMENT_BYTES = "52428800";
assert.equal(getLinearConfig()?.maxAttachmentBytes, 50 * 1024 * 1024);
assert.equal(feedbackAttachmentLimitBytes(), 50 * 1024 * 1024);
delete process.env.LINEAR_MAX_ATTACHMENT_BYTES;

/* ------------------------------------------------------------------
 * Issue body context
 * ------------------------------------------------------------------ */

{
	const body = buildIssueBody({
		type: "bug",
		reporterId: "42",
		reporterUsername: "hansklein",
		description: "The quest log does not load.",
		steps: "Open it.",
		context: {
			guildId: "100",
			channelId: "200",
			messageId: "300",
			gameVersion: "1.4.2",
			platform: "Discord activity",
		},
	});
	assert.ok(body.includes("Discord channel: https://discord.com/channels/100/200"));
	assert.ok(body.includes("Discord message: https://discord.com/channels/100/200/300"));
	assert.ok(body.includes("Game version: 1.4.2"));
	assert.ok(body.includes("Platform: Discord activity"));
}

/* ------------------------------------------------------------------
 * Labels and issue creation
 * ------------------------------------------------------------------ */

{
	configureLinear();
	const calls: GraphqlCall[] = [];
	globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { query: string; variables: any };
		const call = { query: body.query, variables: body.variables, headers: asHeaders(init?.headers) };
		calls.push(call);
		if (body.query.includes("issueLabels")) {
			return graphqlPayload({
				issueLabels: {
					nodes: [
						{ id: "label-discord", name: "from-discord", isGroup: false },
						{ id: "label-feature-request", name: "Feature Request", isGroup: false },
						{ id: "label-group", name: "Feature", isGroup: true },
					],
				},
			});
		}
		if (body.query.includes("issueCreate")) {
			return graphqlPayload({
				issueCreate: {
					success: true,
					issue: { id: ISSUE_ID, identifier: "DBR-42", number: 42, url: "https://linear.app/test/issue/DBR-42/x" },
				},
			});
		}
		throw new Error(`unexpected GraphQL operation: ${body.query}`);
	}) as typeof fetch;

	const result = await createLinearFeedbackIssue({ type: "feature", title: "Add a queue", body: "body" });
	assert.equal(result.ok, true);
	assert.equal(result.ok === true && result.identifier, "DBR-42");
	assert.equal(result.ok === true && result.number, 42);
	assert.equal(result.ok === true && result.id, ISSUE_ID);

	const issueCall = calls.find((call) => call.query.includes("issueCreate"))!;
	assert.equal(issueCall.headers.get("Authorization"), "lin_api_test", "personal keys are sent without a Bearer prefix");
	assert.ok(calls[0]!.query.includes("FeedbackLabels($teamId: ID!)"), "the team filter variable matches the schema's ID scalar");
	assert.equal(issueCall.variables.input.teamId, TEAM_ID);
	assert.equal(issueCall.variables.input.stateId, STATE_ID, "the issue opens in Triage");
	assert.equal(issueCall.variables.input.title, "Add a queue");
	assert.equal(issueCall.variables.input.description, "body");
	assert.match(issueCall.variables.input.id, /^[0-9a-f-]{36}$/i, "issueCreate carries a stable client UUID");
	assert.deepEqual(
		issueCall.variables.input.labelIds.sort(),
		["label-discord", "label-feature-request"].sort(),
		"GitHub type/provenance metadata maps onto matching Linear labels",
	);
	restore();
}

{
	configureLinear();
	const calls: GraphqlCall[] = [];
	globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { query: string; variables: any };
		calls.push({ query: body.query, variables: body.variables, headers: asHeaders(init?.headers) });
		if (body.query.includes("issueLabels")) {
			return graphqlPayload({ issueLabels: { nodes: [] } });
		}
		if (body.query.includes("issueLabelCreate")) {
			return graphqlPayload({
				issueLabelCreate: {
					success: true,
					issueLabel: { id: `created-${body.variables.input.name}`, name: body.variables.input.name },
				},
			});
		}
		if (body.query.includes("issueCreate")) {
			return graphqlPayload({
				issueCreate: { success: true, issue: { id: ISSUE_ID, identifier: "DBR-1", number: 1, url: "" } },
			});
		}
		throw new Error(`unexpected GraphQL operation: ${body.query}`);
	}) as typeof fetch;

	const result = await createLinearFeedbackIssue({ type: "bug", title: "Broken", body: "body" });
	assert.equal(result.ok, true);
	const labelCreates = calls.filter((call) => call.query.includes("issueLabelCreate"));
	assert.deepEqual(
		labelCreates.map((call) => call.variables.input.name),
		["Bug", "from-discord"],
		"missing Linear labels are created in the target team",
	);
	const issueCall = calls.find((call) => call.query.includes("issueCreate"))!;
	assert.deepEqual(issueCall.variables.input.labelIds, ["created-Bug", "created-from-discord"]);
	restore();
}

{
	configureLinear();
	let issueAttempts = 0;
	const issueInputs: any[] = [];
	globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { query: string; variables: any };
		if (body.query.includes("issueLabels")) {
			return graphqlPayload({
				issueLabels: { nodes: [{ id: "label-discord", name: "from-discord" }, { id: "label-bug", name: "Bug" }] },
			});
		}
		if (body.query.includes("issueCreate")) {
			issueAttempts += 1;
			issueInputs.push(body.variables.input);
			if (issueAttempts === 1) return jsonResponse({ errors: [{ message: "temporary" }] }, 500);
			return graphqlPayload({
				issueCreate: { success: true, issue: { id: ISSUE_ID, identifier: "DBR-9", number: 9, url: "" } },
			});
		}
		throw new Error(`unexpected GraphQL operation: ${body.query}`);
	}) as typeof fetch;

	const result = await createLinearFeedbackIssue({ type: "bug", title: "Retry me", body: "body" });
	assert.equal(result.ok, true, "a transient Linear failure is retried");
	assert.equal(issueAttempts, 2);
	assert.equal(issueInputs[0].id, issueInputs[1].id, "the retry keeps the same idempotency UUID");
	restore();
}

{
	configureLinear();
	let issueAttempts = 0;
	globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { query: string };
		if (body.query.includes("issueLabels")) {
			return graphqlPayload({ issueLabels: { nodes: [] } });
		}
		if (body.query.includes("issueLabelCreate")) {
			return jsonResponse({ errors: [{ message: "permission denied" }] }, 403);
		}
		if (body.query.includes("issueCreate")) {
			issueAttempts += 1;
			return jsonResponse({ errors: [{ message: "invalid state" }] }, 400);
		}
		throw new Error(`unexpected GraphQL operation: ${body.query}`);
	}) as typeof fetch;

	const result = await createLinearFeedbackIssue({ type: "bug", title: "Bad state", body: "body" });
	assert.equal(result.ok, false);
	assert.equal(result.ok === false && result.reason, "invalid");
	assert.equal(issueAttempts, 1, "a validation error is not retried");
	restore();
}

{
	clearLinear();
	const result = await createLinearFeedbackIssue({ type: "bug", title: "No config", body: "body" });
	assert.equal(result.ok, false);
	assert.equal(result.ok === false && result.reason, "not-configured");
	restore();
}

/* ------------------------------------------------------------------
 * Streaming uploads into Linear asset storage
 * ------------------------------------------------------------------ */

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Buffer> {
	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	return Buffer.concat(chunks);
}

{
	configureLinear();
	const bytes = Buffer.from("png-bytes");
	const putCalls: Array<{ body: unknown; bytes: Buffer; headers: Headers }> = [];
	const uploadVariables: any[] = [];
	let cdnCalls = 0;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (url === CDN_IMAGE) {
			cdnCalls += 1;
			return new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } });
		}
		if (url === LINEAR_API) {
			const body = JSON.parse(String(init?.body)) as { query: string; variables: any };
			assert.ok(body.query.includes("fileUpload"), "only fileUpload is needed before the PUT");
			uploadVariables.push(body.variables);
			return graphqlPayload({
				fileUpload: {
					success: true,
					uploadFile: {
						uploadUrl: UPLOAD_URL,
						assetUrl: ASSET_URL,
						headers: [{ key: "x-amz-meta-test", value: "yes" }],
					},
				},
			});
		}
		if (url === UPLOAD_URL) {
			assert.equal(init?.method, "PUT");
			const body = init?.body;
			const received = body instanceof ReadableStream ? await readStreamBytes(body) : Buffer.from(body as Buffer);
			putCalls.push({ body, bytes: received, headers: asHeaders(init?.headers) });
			return new Response(null, { status: 200 });
		}
		throw new Error(`unexpected fetch ${url}`);
	}) as typeof fetch;

	const out = await uploadLinearAttachments({
		attachments: [
			{ url: CDN_IMAGE, filename: "shot.png", isImage: true, contentType: "image/png", size: bytes.byteLength },
		],
	});
	assert.deepEqual(out.failed, []);
	assert.deepEqual(out.tooLarge, []);
	assert.equal(out.attachments[0].archived, true);
	assert.equal(out.attachments[0].url, ASSET_URL);
	assert.equal(out.attachments[0].size, bytes.byteLength);
	assert.equal(cdnCalls, 1);
	assert.equal(uploadVariables[0].contentType, "image/png");
	assert.equal(uploadVariables[0].filename, "shot.png");
	assert.equal(uploadVariables[0].size, bytes.byteLength);
	assert.equal(putCalls.length, 1);
	assert.ok(putCalls[0].body instanceof ReadableStream, "a known-size file streams instead of buffering");
	assert.deepEqual(putCalls[0].bytes, bytes);
	assert.equal(putCalls[0].headers.get("content-type"), "image/png");
	assert.equal(putCalls[0].headers.get("cache-control"), "public, max-age=31536000");
	assert.equal(putCalls[0].headers.get("x-amz-meta-test"), "yes", "signed headers are copied onto the PUT");
	assert.equal(putCalls[0].headers.get("content-length"), String(bytes.byteLength));
	restore();
}

{
	configureLinear();
	const bytes = Buffer.from("video-bytes");
	let putAttempts = 0;
	let cdnCalls = 0;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (url === CDN_IMAGE) {
			cdnCalls += 1;
			return new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } });
		}
		if (url === LINEAR_API) {
			return graphqlPayload({
				fileUpload: {
					success: true,
					uploadFile: { uploadUrl: UPLOAD_URL, assetUrl: ASSET_URL, headers: [] },
				},
			});
		}
		if (url === UPLOAD_URL) {
			putAttempts += 1;
			if (init?.body instanceof ReadableStream) await readStreamBytes(init.body);
			return new Response(null, { status: putAttempts === 1 ? 500 : 200 });
		}
		throw new Error(`unexpected fetch ${url}`);
	}) as typeof fetch;

	const out = await uploadLinearAttachments({
		attachments: [{ url: CDN_IMAGE, filename: "clip.mp4", isImage: false, contentType: "video/mp4", size: bytes.byteLength }],
	});
	assert.deepEqual(out.failed, []);
	assert.equal(out.attachments[0].archived, true, "a failed PUT is retried with a fresh download and signed URL");
	assert.equal(putAttempts, 2);
	assert.equal(cdnCalls, 2, "a consumed stream is never reused across retries");
	restore();
}

{
	configureLinear();
	process.env.LINEAR_MAX_ATTACHMENT_BYTES = "10";
	let cdnCalls = 0;
	globalThis.fetch = (async (input: unknown) => {
		if (String(input) === CDN_IMAGE) cdnCalls += 1;
		throw new Error(`unexpected fetch ${String(input)}`);
	}) as typeof fetch;
	const out = await uploadLinearAttachments({
		attachments: [{ url: CDN_IMAGE, filename: "huge.mp4", isImage: false, contentType: "video/mp4", size: 11 }],
	});
	assert.deepEqual(out.tooLarge, ["huge.mp4"]);
	assert.equal(out.attachments[0].archived, false);
	assert.equal(out.attachments[0].tooLarge, true);
	assert.equal(out.attachments[0].url, CDN_IMAGE, "a refused file keeps only its expiring Discord URL");
	assert.equal(cdnCalls, 0, "a declared oversized file is never downloaded");
	restore();
}

{
	configureLinear();
	const bytes = Buffer.from("unknown-length");
	let putBody: unknown;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (url === CDN_IMAGE) return new Response(bytes);
		if (url === LINEAR_API) {
			const body = JSON.parse(String(init?.body)) as { variables: any };
			assert.equal(body.variables.size, bytes.byteLength, "the fallback measures before requesting fileUpload");
			return graphqlPayload({
				fileUpload: { success: true, uploadFile: { uploadUrl: UPLOAD_URL, assetUrl: ASSET_URL, headers: [] } },
			});
		}
		if (url === UPLOAD_URL) {
			putBody = init?.body;
			return new Response(null, { status: 200 });
		}
		throw new Error(`unexpected fetch ${url}`);
	}) as typeof fetch;
	const out = await uploadLinearAttachments({
		attachments: [{ url: CDN_IMAGE, filename: "shot.png", isImage: true, contentType: "image/png" }],
	});
	assert.equal(out.attachments[0].archived, true);
	assert.ok(Buffer.isBuffer(putBody), "only a truly unknown-length download uses the bounded buffered fallback");
	restore();
}

{
	configureLinear();
	let putAttempts = 0;
	globalThis.fetch = (async (input: unknown) => {
		const url = String(input);
		if (url === CDN_IMAGE) return new Response(Buffer.from("x"), { headers: { "content-length": "1" } });
		if (url === LINEAR_API) {
			return graphqlPayload({
				fileUpload: { success: true, uploadFile: { uploadUrl: UPLOAD_URL, assetUrl: ASSET_URL, headers: [] } },
			});
		}
		if (url === UPLOAD_URL) {
			putAttempts += 1;
			return new Response(null, { status: 500 });
		}
		throw new Error(`unexpected fetch ${url}`);
	}) as typeof fetch;
	const out = await uploadLinearAttachments({
		attachments: [{ url: CDN_IMAGE, filename: "shot.png", isImage: true, contentType: "image/png", size: 1 }],
	});
	assert.deepEqual(out.failed, ["shot.png"]);
	assert.equal(out.attachments[0].archived, false);
	assert.equal(putAttempts, 2, "upload failure is retried once before degrading the issue note");
	restore();
}

/* ------------------------------------------------------------------
 * attachmentCreate links uploaded assets to the Linear issue
 * ------------------------------------------------------------------ */

{
	configureLinear();
	const inputs: any[] = [];
	globalThis.fetch = (async (_input: unknown, init?: RequestInit) => {
		const body = JSON.parse(String(init?.body)) as { query: string; variables: any };
		assert.ok(body.query.includes("attachmentCreate"));
		inputs.push(body.variables.input);
		return graphqlPayload({ attachmentCreate: { success: true, attachment: { id: `att-${inputs.length}` } } });
	}) as typeof fetch;

	const failed = await createLinearAttachmentLinks({
		issueId: ISSUE_ID,
		attachments: [
			{ url: ASSET_URL, filename: "shot.png", isImage: true, size: 100, archived: true },
			{ url: "https://linear-assets.test/clip.mp4", filename: "clip.mp4", isImage: false, archived: true },
		],
	});
	assert.deepEqual(failed, []);
	assert.equal(inputs.length, 2);
	assert.equal(inputs[0].issueId, ISSUE_ID);
	assert.equal(inputs[0].url, ASSET_URL);
	assert.equal(inputs[0].title, "shot.png");
	restore();
}


/* ------------------------------------------------------------------
 * `/feedback` modal wiring end to end, with Discord/Linear HTTP stubbed
 * ------------------------------------------------------------------ */

{
	configureLinear();
	const bytes = Buffer.from("png-bytes");
	const attachmentId = "1000000000000000001";
	const operations: Array<{ query: string; variables: any }> = [];
	let editContent = "";
	let deferred = false;
	globalThis.fetch = (async (input: unknown, init?: RequestInit) => {
		const url = String(input);
		if (url === CDN_IMAGE) {
			return new Response(bytes, { headers: { "content-length": String(bytes.byteLength) } });
		}
		if (url === LINEAR_API) {
			const body = JSON.parse(String(init?.body)) as { query: string; variables: any };
			operations.push(body);
			if (body.query.includes("issueLabels")) {
				return graphqlPayload({
					issueLabels: {
						nodes: [
							{ id: "label-bug", name: "Bug", isGroup: false },
							{ id: "label-discord", name: "from-discord", isGroup: false },
						],
					},
				});
			}
			if (body.query.includes("fileUpload")) {
				return graphqlPayload({
					fileUpload: {
						success: true,
						uploadFile: { uploadUrl: UPLOAD_URL, assetUrl: ASSET_URL, contentType: "image/png", headers: [] },
					},
				});
			}
			if (body.query.includes("issueCreate")) {
				return graphqlPayload({
					issueCreate: {
						success: true,
						issue: { id: ISSUE_ID, identifier: "ACI-77", number: 77, url: "https://linear.app/test/issue/ACI-77/x" },
					},
				});
			}
			if (body.query.includes("attachmentCreate")) {
				return graphqlPayload({ attachmentCreate: { success: true, attachment: { id: "attachment-1" } } });
			}
			throw new Error(`unexpected GraphQL operation: ${body.query}`);
		}
		if (url === UPLOAD_URL) {
			if (init?.body instanceof ReadableStream) assert.deepEqual(await readStreamBytes(init.body), bytes);
			return new Response(null, { status: 200 });
		}
		throw new Error(`unexpected fetch ${url}`);
	}) as typeof fetch;

	await feedbackModal.handler({
		member: { user: { id: "42", username: "hansklein" } },
		guild_id: "555",
		channel_id: "666",
		message: { id: "777" },
		data: {
			resolved: {
				attachments: {
					[attachmentId]: {
						id: attachmentId,
						filename: "shot.png",
						content_type: "image/png",
						url: CDN_IMAGE,
						size: bytes.byteLength,
					},
				},
			},
		},
		getRadioGroupValue: () => "bug",
		getTextFieldValue: (customId: string) => {
			if (customId.endsWith("title")) return "Quest log breaks";
			if (customId.endsWith("description")) return "The quest log does not load.";
			if (customId.endsWith("steps")) return "Open the quest log.";
			return "";
		},
		getFileUploadValues: () => [attachmentId],
		reply: () => Promise.resolve({}),
		deferReply: () => {
			deferred = true;
			return { type: 5 };
		},
		editReply: (data: any) => {
			editContent = String(data?.content ?? "");
			return Promise.resolve({});
		},
	} as any);

	assert.equal(deferred, true);
	assert.ok(editContent.includes("ACI-77"), editContent);
	const issueCreate = operations.find((operation) => operation.query.includes("issueCreate"))!;
	const input = issueCreate.variables.input;
	assert.equal(input.stateId, STATE_ID);
	assert.deepEqual(input.labelIds, ["label-bug", "label-discord"]);
	assert.ok(input.description.includes("Reported by hansklein (42)"));
	assert.ok(input.description.includes("Discord channel: https://discord.com/channels/555/666"));
	assert.ok(input.description.includes("Discord message: https://discord.com/channels/555/666/777"));
	assert.ok(input.description.includes(`![shot.png](<${ASSET_URL}>)`), "the permanent asset URL is embedded");
	assert.ok(!input.description.includes(CDN_IMAGE), "the expiring CDN URL is not embedded after a successful upload");
	const attachmentCreate = operations.find((operation) => operation.query.includes("attachmentCreate"))!;
	assert.equal(attachmentCreate.variables.input.issueId, ISSUE_ID);
	assert.equal(attachmentCreate.variables.input.url, ASSET_URL);
	restore();
}

restore();
console.log("linearFeedback.test.ts passed");
