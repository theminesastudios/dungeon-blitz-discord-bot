import { safeFilename } from "./bugAttachments.js";
import {
	getLinearConfig,
	linearGraphqlRetried,
	linearMissingConfigDetail,
	type LinearConfig,
} from "./linearIssues.js";
import { errorMessage, logWarn } from "./logger.js";
import type { ReportAttachment } from "./feedbackShared.js";

/**
 * Copies Discord modal uploads into Linear's private asset storage.
 *
 * Discord's signed ephemeral URL expires within about a day, so the download and
 * Linear upload happen before the issue is created. Whenever Discord (or the CDN
 * response) supplies the byte length, the CDN response body is passed straight
 * into the signed PUT as a stream; only a response with no trustworthy length is
 * buffered, still bounded by the same per-file cap.
 */

const DOWNLOAD_TIMEOUT_MS = 15_000;
const UPLOAD_TIMEOUT_MS = 30_000;
const UPLOAD_ATTEMPTS = 2;

const FILE_UPLOAD_MUTATION = `
mutation FeedbackFileUpload($contentType: String!, $filename: String!, $size: Int!) {
  fileUpload(contentType: $contentType, filename: $filename, size: $size) {
    success
    uploadFile {
      uploadUrl
      assetUrl
      contentType
      headers { key value }
    }
  }
}`;

export type LinearArchiveOutcome = {
	attachments: ReportAttachment[];
	tooLarge: string[];
	failed: string[];
};

type LinearUploadTarget = {
	uploadUrl: string;
	assetUrl: string;
	contentType: string;
	headers: Array<{ key: string; value: string }>;
};

class LinearUploadError extends Error {
	constructor(
		message: string,
		readonly tooLarge = false,
	) {
		super(message);
	}
}

function contentTypeFor(attachment: ReportAttachment): string {
	const value = attachment.contentType?.trim();
	return value && !value.includes("\n") && !value.includes("\r") ? value : "application/octet-stream";
}

async function openDiscordDownload(
	attachment: ReportAttachment,
	maxBytes: number,
): Promise<{ response: Response; size: number | null }> {
	if (typeof attachment.size === "number" && attachment.size > maxBytes) {
		throw new LinearUploadError(`${attachment.size} bytes exceeds ${maxBytes}`, true);
	}

	let response: Response;
	try {
		response = await fetch(attachment.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
	} catch (error) {
		throw new LinearUploadError(errorMessage(error));
	}
	if (!response.ok || !response.body) {
		throw new LinearUploadError(`Discord CDN answered ${response.status}`);
	}

	const declaredHeader = Number(response.headers.get("content-length") ?? NaN);
	const declared = Number.isFinite(declaredHeader) && declaredHeader >= 0 ? declaredHeader : null;
	// fetch() yields decoded bytes, so Discord's metadata is the authoritative raw
	// file size when present; Content-Length is only the compressed/on-wire length.
	const size = typeof attachment.size === "number" ? attachment.size : declared;
	if (size !== null && size > maxBytes) {
		await response.body.cancel().catch(() => {});
		throw new LinearUploadError(`${size} bytes exceeds ${maxBytes}`, true);
	}
	return { response, size };
}

/** Counting transform: even a lying Content-Length cannot push more than the cap into Linear. */
function limitStream(stream: ReadableStream<Uint8Array>, maxBytes: number) {
	let total = 0;
	let exceeded = false;
	const limited = stream.pipeThrough(
		new TransformStream<Uint8Array, Uint8Array>({
			transform(chunk, controller) {
				total += chunk.byteLength;
				if (total > maxBytes) {
					exceeded = true;
					controller.terminate();
					return;
				}
				controller.enqueue(chunk);
			},
		}),
	);
	return {
		stream: limited,
		stats: () => ({ total, exceeded }),
	};
}

async function readBounded(stream: ReadableStream<Uint8Array>, maxBytes: number): Promise<Buffer> {
	const limited = limitStream(stream, maxBytes);
	const chunks: Uint8Array[] = [];
	const reader = limited.stream.getReader();
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		chunks.push(value);
	}
	const stats = limited.stats();
	if (stats.exceeded) throw new LinearUploadError(`over ${maxBytes} bytes`, true);
	return Buffer.concat(chunks);
}

async function requestLinearUpload(
	config: LinearConfig,
	attachment: ReportAttachment,
	size: number,
): Promise<LinearUploadTarget> {
	const filename = safeFilename(attachment.filename, "attachment.bin");
	const data = await linearGraphqlRetried<{
		fileUpload?: {
			success?: boolean;
			uploadFile?: {
				uploadUrl?: string;
				assetUrl?: string;
				contentType?: string;
				headers?: Array<{ key?: string; value?: string }>;
			} | null;
		};
	}>(config, FILE_UPLOAD_MUTATION, {
		contentType: contentTypeFor(attachment),
		filename,
		size,
	});
	const uploadFile = data.fileUpload?.uploadFile;
	if (!data.fileUpload?.success || !uploadFile?.uploadUrl || !uploadFile.assetUrl) {
		throw new LinearUploadError("Linear did not return a signed upload URL.");
	}
	return {
		uploadUrl: uploadFile.uploadUrl,
		assetUrl: uploadFile.assetUrl,
		contentType: uploadFile.contentType || contentTypeFor(attachment),
		headers: (uploadFile.headers ?? []).flatMap((header) =>
			header.key && header.value ? [{ key: header.key, value: header.value }] : [],
		),
	};
}

/** workerd only sends a Content-Length for a FixedLengthStream; Node ignores this helper. */
function fixedLengthBody(stream: ReadableStream<Uint8Array>, size: number): ReadableStream<Uint8Array> {
	const fixedLengthStream = (globalThis as { FixedLengthStream?: new (size: number) => {
		readable: ReadableStream<Uint8Array>;
		writable: WritableStream<Uint8Array>;
	} }).FixedLengthStream;
	if (!fixedLengthStream) return stream;
	const fixed = new fixedLengthStream(size);
	stream.pipeTo(fixed.writable).catch(() => {
		// The PUT itself fails when its fixed-length body breaks; this catch only stops
		// the piping promise surfacing as a second, unhandled rejection.
	});
	return fixed.readable;
}

async function putLinearFile(input: {
	target: LinearUploadTarget;
	body: ReadableStream<Uint8Array> | Buffer;
	contentType: string;
	size: number;
}): Promise<void> {
	const headers = new Headers();
	headers.set("Content-Type", input.contentType);
	headers.set("Cache-Control", "public, max-age=31536000");
	// Linear signs some required headers into the upload URL; omitting one is the
	// documented cause of a 403, so copy every header fileUpload returned.
	for (const header of input.target.headers) headers.set(header.key, header.value);
	headers.set("Content-Length", String(input.size));

	const body = input.body instanceof ReadableStream ? fixedLengthBody(input.body, input.size) : input.body;
	const init = {
		method: "PUT",
		headers,
		body,
		// Node requires this for a streaming request body; workerd ignores the hint.
		duplex: "half",
		signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
	} as RequestInit & { duplex: "half" };
	const response = await fetch(input.target.uploadUrl, init);
	if (!response.ok) {
		throw new LinearUploadError(`Linear storage answered ${response.status}`);
	}
}

async function uploadOneAttempt(
	config: LinearConfig,
	attachment: ReportAttachment,
	maxBytes: number,
): Promise<{ assetUrl: string; size: number }> {
	const { response, size } = await openDiscordDownload(attachment, maxBytes);

	if (size !== null) {
		const limited = limitStream(response.body!, maxBytes);
		const target = await requestLinearUpload(config, attachment, size);
		try {
			await putLinearFile({ target, body: limited.stream, contentType: target.contentType, size });
		} catch (error) {
			if (limited.stats().exceeded) throw new LinearUploadError(`over ${maxBytes} bytes`, true);
			throw error;
		}
		const stats = limited.stats();
		if (stats.exceeded) throw new LinearUploadError(`over ${maxBytes} bytes`, true);
		if (stats.total !== size) {
			throw new LinearUploadError(`Discord sent ${stats.total} bytes, expected ${size}`);
		}
		return { assetUrl: target.assetUrl, size };
	}

	// No trustworthy length: the signed upload cannot be requested before the bytes
	// are known. This path is bounded by the same cap and is only for CDNs that omit
	// both Discord's metadata size and Content-Length.
	const bytes = await readBounded(response.body!, maxBytes);
	const target = await requestLinearUpload(config, attachment, bytes.byteLength);
	await putLinearFile({ target, body: bytes, contentType: target.contentType, size: bytes.byteLength });
	return { assetUrl: target.assetUrl, size: bytes.byteLength };
}

async function uploadOne(
	config: LinearConfig,
	attachment: ReportAttachment,
	maxBytes: number,
): Promise<{ assetUrl: string; size: number }> {
	let lastError: unknown;
	for (let attempt = 0; attempt < UPLOAD_ATTEMPTS; attempt += 1) {
		try {
			return await uploadOneAttempt(config, attachment, maxBytes);
		} catch (error) {
			lastError = error;
			// Retrying an oversized file cannot help; every other download/upload failure
			// gets one fresh signed URL and one fresh CDN download.
			if (error instanceof LinearUploadError && error.tooLarge) break;
			if (attempt < UPLOAD_ATTEMPTS - 1) await new Promise((resolve) => setTimeout(resolve, 250));
		}
	}
	throw lastError;
}

/**
 * Replaces each attachment's Discord URL with its permanent Linear asset URL.
 * Never throws: a failed upload must not stop the feedback issue itself. The
 * original expiring URL is kept and marked so the issue carries a visible warning.
 */
export async function uploadLinearAttachments(input: {
	attachments: ReportAttachment[];
}): Promise<LinearArchiveOutcome> {
	const outcome: LinearArchiveOutcome = { attachments: [...input.attachments], tooLarge: [], failed: [] };
	if (input.attachments.length === 0) return outcome;
	const config = getLinearConfig();
	if (!config) {
		logWarn("linearAttachments", "Linear is not configured; attachments were not uploaded", {
			detail: linearMissingConfigDetail(),
		});
		outcome.failed = input.attachments.map((attachment) => attachment.filename);
		outcome.attachments = input.attachments.map((attachment) => ({ ...attachment, archived: false }));
		return outcome;
	}

	// Linear asks clients to finish one prepared upload before preparing the next;
	// with at most three modal files this stays quick and avoids signed-URL ordering surprises.
	for (const [index, attachment] of input.attachments.entries()) {
		try {
			const uploaded = await uploadOne(config, attachment, config.maxAttachmentBytes);
			outcome.attachments[index] = {
				...attachment,
				url: uploaded.assetUrl,
				size: uploaded.size,
				archived: true,
			};
		} catch (error) {
			const tooLarge = error instanceof LinearUploadError && error.tooLarge;
			if (tooLarge) outcome.tooLarge.push(attachment.filename);
			else outcome.failed.push(attachment.filename);
			outcome.attachments[index] = { ...attachment, archived: false, tooLarge };
			logWarn("linearAttachments", "Could not copy attachment into Linear", {
				filename: attachment.filename,
				tooLarge,
				error: errorMessage(error),
			});
		}
	}
	return outcome;
}
