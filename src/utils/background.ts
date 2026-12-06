import { AsyncLocalStorage } from "node:async_hooks";

export type BackgroundExecutionContext = {
	waitUntil: (promise: Promise<unknown>) => void;
	requestResources?: Map<string, Promise<{ close: () => Promise<void> }>>;
};

const storage = new AsyncLocalStorage<BackgroundExecutionContext>();

/** Runs one request/cron invocation with the host lifetime extension context. */
export function runWithBackgroundContext<T>(
	context: BackgroundExecutionContext,
	callback: () => T,
): T {
	if (!context.requestResources) context.requestResources = new Map();
	return storage.run(context, callback);
}

export function getBackgroundContext(): BackgroundExecutionContext | undefined {
	return storage.getStore();
}

export async function closeBackgroundResources(
	context: BackgroundExecutionContext,
): Promise<void> {
	const resources = [...(context.requestResources?.values() ?? [])];
	context.requestResources?.clear();
	await Promise.allSettled(
		resources.map(async (resource) => (await resource).close()),
	);
}

/**
 * Host-independent replacement for @vercel/functions' waitUntil. Outside a
 * request context the promise is already running, so this intentionally no-ops.
 */
export function waitUntil(promise: Promise<unknown>): void {
	try {
		storage.getStore()?.waitUntil(promise);
	} catch {
		// The promise is already running; waitUntil is only a runtime lifetime hint.
	}
}
