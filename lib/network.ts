import { lookup } from "node:dns/promises";
import { get } from "node:https";
import { isIP } from "node:net";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import ipaddr from "ipaddr.js";
export const limits = {
	sources: 100,
	parallel: 3,
	timeout: 20000,
	bytes: 5 * 1024 * 1024,
	entries: 200,
	characters: 100000,
};
export class FeedError extends Error {
	retry: boolean;
	constructor(code: string, retry = false) {
		super(code);
		this.retry = retry;
	}
}
export function publicAddress(ip: string) {
	if (!isIP(ip) || ip.includes("%") || ip === "168.63.129.16") return false;
	const address = ipaddr.parse(ip);
	return address.range() === "unicast" && (address.kind() === "ipv4" || (address.toByteArray()[0] & 224) === 32);
}
export function target(raw: string) {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		throw new FeedError("blocked URL");
	}
	const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
	if (
		url.protocol !== "https:" ||
		url.username ||
		url.password ||
		!host ||
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host === "metadata.google.internal" ||
		(isIP(host) && !publicAddress(host))
	)
		throw new FeedError("blocked destination");
	url.hash = "";
	return url;
}
export type Reply = {
	status: number;
	body?: string;
	location?: string;
	etag?: string;
	lastModified?: string;
	retryAfter?: string;
	base?: string;
};
export type Transport = (url: string, headers: Record<string, string>, signal: AbortSignal) => Promise<Reply>;
type Request = (url: URL, address: string, headers: Record<string, string>, signal: AbortSignal) => Promise<Reply>;
const request: Request = (url, address, headers, signal) =>
	new Promise((resolve, reject) => {
		const req = get(
			url,
			{
				agent: false,
				signal,
				family: isIP(address),
				lookup: (_host, _options, done) => done(null, address, isIP(address)),
				headers: { ...headers, "accept-encoding": "gzip, br, deflate", "user-agent": "OboKnowledge/0.1" },
			},
			(response) => {
				const status = response.statusCode ?? 0;
				const h = response.headers;
				const reply = {
					status,
					location: h.location,
					etag: h.etag,
					lastModified: h["last-modified"],
					retryAfter: h["retry-after"],
				};
				if (status !== 200) {
					response.destroy();
					resolve(reply);
					return;
				}
				async function collect() {
					const encoding = h["content-encoding"];
					const decoder =
						encoding === "gzip"
							? createGunzip()
							: encoding === "deflate"
								? createInflate()
								: encoding === "br"
									? createBrotliDecompress()
									: undefined;
					if (encoding && encoding !== "identity" && !decoder) throw new FeedError("unsupported encoding");
					if (decoder) response.on("error", (e) => decoder.destroy(e));
					const chunks: Buffer[] = [];
					let size = 0;
					for await (const chunk of decoder ? response.pipe(decoder) : response) {
						size += chunk.length;
						if (size > limits.bytes) throw new FeedError("feed too large");
						chunks.push(chunk);
					}
					if (!response.complete) throw new FeedError("truncated", true);
					return { ...reply, body: new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)) };
				}
				collect()
					.then(resolve, reject)
					.finally(() => response.destroy());
			},
		);
		req.on("error", reject);
	});
const hosts = new Map<string, Promise<void>>();
async function serialized<T>(host: string, fn: () => Promise<T>) {
	const previous = hosts.get(host);
	let release = () => {};
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	hosts.set(host, gate);
	await previous;
	try {
		return await fn();
	} finally {
		release();
		if (hosts.get(host) === gate) hosts.delete(host);
	}
}
export async function download(
	raw: string,
	headers: Record<string, string>,
	stop: AbortSignal,
	resolve = async (host: string) => (await lookup(host, { all: true })).map((a) => a.address),
	send: Request = request,
) {
	let url = target(raw);
	for (let hop = 0; hop <= 3; hop++) {
		const host = url.hostname.replace(/^\[|\]$/g, "").replace(/\.$/, "");
		const reply = await serialized(host, async () => {
			stop.throwIfAborted();
			const signal = AbortSignal.any([stop, AbortSignal.timeout(limits.timeout)]);
			const addresses = await Promise.race([
				resolve(host),
				new Promise<never>((_, reject) =>
					signal.addEventListener("abort", () => reject(new FeedError("timeout", true)), { once: true }),
				),
			]);
			if (!addresses.length || !addresses.every(publicAddress)) throw new FeedError("blocked DNS");
			return send(url, addresses[0], headers, signal);
		});
		if (![301, 302, 303, 307, 308].includes(reply.status)) return { ...reply, base: url.href };
		if (!reply.location) throw new FeedError("invalid redirect");
		const next = target(new URL(reply.location, url).href);
		if (next.origin !== url.origin) headers = {};
		url = next;
	}
	throw new FeedError("too many redirects");
}
