// Explicit opt-in. Contact only public feeds listed in a JSON file. Never print feed content.
import { readFileSync } from "node:fs";
import { parse } from "../lib/feed.ts";
import { download, FeedError } from "../lib/network.ts";

const file = process.argv[2] ?? new URL("./sources.example.json", import.meta.url);
const sources = JSON.parse(readFileSync(file, "utf8")) as { name: string; url: string }[];

for (const source of sources) {
	try {
		const reply = await download(source.url, {}, new AbortController().signal);
		if (reply.status !== 200) throw new FeedError(`HTTP ${reply.status}`);
		const feed = parse(reply.body ?? "", reply.base);
		console.log(source.name, feed.entries.length, feed.partial ? "partial" : "ok");
		if (feed.partial) process.exitCode = 1;
	} catch (error) {
		console.error(source.name, error instanceof FeedError ? error.message : "transport failed");
		process.exitCode = 1;
	}
}
