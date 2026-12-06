import { MongoClient, type MongoClientOptions } from "mongodb";
import { getBackgroundContext } from "./background.js";

const fallbackClients = new Map<string, Promise<MongoClient>>();

/**
 * Mongo clients are request-scoped on Workers: sockets opened for one request
 * cannot be reused by another. Outside that context (tests/scripts) the small
 * process-level cache preserves the previous serverless behavior. Do not pass
 * socketTimeoutMS: Mongo wire responses time out under workerd when it is set.
 */
export async function getWorkerMongoClient(
	uri: string,
	options: MongoClientOptions = { ignoreUndefined: true },
): Promise<MongoClient> {
	const key = `${uri}\n${JSON.stringify(options)}`;
	const context = getBackgroundContext();
	const cache = context?.requestResources ?? fallbackClients;
	const existing = cache.get(key) as Promise<MongoClient> | undefined;
	if (existing) return existing;

	const promise = (async () => {
		const client = new MongoClient(uri, options);
		await client.connect();
		return client;
	})().catch((error) => {
		cache.delete(key);
		throw error;
	});
	cache.set(key, promise);
	return promise;
}
