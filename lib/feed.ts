import { parseFeed } from "feedsmith";
import { convert } from "html-to-text";
import { SaxesParser } from "saxes";
import { FeedError, limits } from "./network.ts";

function clean(raw = "") {
	return convert(raw, {
		wordwrap: false,
		limits: { maxInputLength: limits.bytes },
		selectors: ["img", "script", "style", "iframe", "object", "svg", "a"].map((selector) => ({
			selector,
			format: selector === "a" ? "inline" : "skip",
		})),
	})
		.replace(/\s+/gu, " ")
		.trim();
}
function link(raw: string | undefined, base: string) {
	if (!raw?.trim()) return null;
	try {
		const u = new URL(raw, base);
		if (!["http:", "https:"].includes(u.protocol) || u.username || u.password) return null;
		u.hash = "";
		for (const key of [...u.searchParams.keys()])
			if (/^(utm_.*|fbclid|gclid|mc_cid|mc_eid)$/i.test(key)) u.searchParams.delete(key);
		return u.href.length <= 4096 ? u.href : null;
	} catch {
		return null;
	}
}
function extract(xml: string) {
	if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw Error();
	let count = 0,
		depth = 0,
		root = "",
		channel = false;
	const parser = new SaxesParser();
	parser.on("opentag", (tag) => {
		depth++;
		if (depth > 100) throw Error();
		if (depth === 1) root = tag.name;
		if (depth === 2 && tag.name === "channel") channel = true;
		if (
			(root === "rss" && depth === 3 && tag.name === "item") ||
			(root === "feed" && depth === 2 && tag.name === "entry")
		)
			count++;
	});
	parser.on("closetag", () => {
		depth--;
	});
	parser.write(xml).close();
	if (!(root === "rss" && channel) && root !== "feed") throw Error();
	const parsed = parseFeed(xml);
	const items =
		parsed.format === "rss"
			? (parsed.feed.items ?? []).map((i) => ({
					id: i.guid?.value,
					href: i.link,
					title: i.title,
					date: i.pubDate,
					content: i.content?.encoded,
					summary: i.description,
				}))
			: parsed.format === "atom"
				? (parsed.feed.entries ?? []).map((i) => ({
						id: i.id,
						href: i.links?.find((l) => !l.rel || l.rel === "alternate")?.href,
						title: i.title?.value,
						date: i.published,
						content: i.content?.value,
						summary: i.summary?.value,
					}))
				: null;
	if (!items) throw Error();
	return { items, count };
}
export function parse(xml: string, base: string) {
	if (Buffer.byteLength(xml) > limits.bytes) throw new FeedError("feed too large");
	let result: ReturnType<typeof extract>;
	try {
		result = extract(xml);
	} catch {
		throw new FeedError("invalid XML or feed");
	}
	const { items, count } = result;
	let skipped = Math.max(0, count - items.length) + Math.max(0, items.length - limits.entries);
	let partial = false;
	const entries = [];
	for (const i of items.slice(0, limits.entries)) {
		const url = link(i.href, base);
		const key = i.id?.trim() || url;
		if (!key || key.length > 4096) {
			skipped++;
			continue;
		}
		const content = clean(i.content);
		const text = content || clean(i.summary);
		const title = clean(i.title);
		const truncated = text.length > limits.characters || title.length > 512 || Boolean(i.href && !url);
		partial ||= truncated;
		const date = Date.parse(i.date ?? "");
		entries.push({
			key,
			title: title.slice(0, 512),
			url,
			publishedAt: Number.isFinite(date) ? date : null,
			body: text.slice(0, limits.characters),
			kind: content ? "content" : text ? "summary" : "metadata",
			truncated,
		});
	}
	return { skipped, partial: partial || skipped > 0, entries };
}
