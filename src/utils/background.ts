import { AsyncLocalStorage } from "node:async_hooks";

export type BackgroundExecutionContext = {
	waitUntil: (promise: Promise<unknown>) => void;
};

const storage = new AsyncLocalStorage<BackgroundExecutionContext>();

/** Runs one request/cron invocation with the host lifetime extension context. */
export function runWithBackgroundContext<T>(
	context: BackgroundExecutionContext,
	callback: () => T,
): T {
	return storage.run(context, callback);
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
