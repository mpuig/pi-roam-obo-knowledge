import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import sources from "../examples/sources.example.json" with { type: "json" };
import { flush, rebuild } from "../lib/export.ts";
import { parse } from "../lib/feed.ts";
import { download, publicAddress, target } from "../lib/network.ts";
import { Store } from "../lib/store.ts";

const url = "https://example.org/feed";
const atom =
	'<feed xmlns="http://www.w3.org/2005/Atom"><entry><link href="/a?q=1&amp;utm_source=b#x"/><summary type="html"><![CDATA[<script>evil()</script><b>Safe</b><img src="bad"> ![[secret]]]]></summary></entry></feed>';
test("Atom relative summary is inert, bounded and undated", () => {
	const entry = parse(atom, url).entries[0];
	assert.equal(entry.url, "https://example.org/a?q=1");
	assert.equal(entry.publishedAt, null);
	assert.equal(entry.kind, "summary");
	assert.equal(entry.body, "Safe ![[secret]]");
	for (const xml of ["<html/>", `<!DOCTYPE feed>${atom}`, atom.slice(0, -2)]) assert.throws(() => parse(xml, url));
	assert.equal(parse(atom.replace("Safe", "a".repeat(100001)), url).partial, true);
	assert.equal(parse(atom.replace(/<link[^>]+\/>/, ""), url).skipped, 1);
});
test("public HTTPS only including DNS answers and redirects", async () => {
	for (const ip of [
		"127.0.0.1",
		"169.254.169.254",
		"10.0.0.1",
		"::1",
		"::ffff:192.168.1.1",
		"fc00::1",
		"fe80::a",
		"100.100.100.200",
	])
		assert.equal(publicAddress(ip), false);
	for (const u of ["http://example.org", "https://user:pass@example.org", "https://[::1]/"])
		assert.throws(() => target(u));
	await assert.rejects(
		download(url, {}, new AbortController().signal, async () => ["127.0.0.1"]),
		/blocked/,
	);
	await assert.rejects(
		download(
			url,
			{},
			new AbortController().signal,
			async () => ["8.8.8.8"],
			async () => ({ status: 302, location: "https://127.0.0.1/" }),
		),
		/blocked/,
	);
});
test("presets preserve pauses, reversals and duplicate items survive failed export and rebuild", (t) => {
	const dir = mkdtempSync(join(tmpdir(), "export-"));
	const db = new Store(dir);
	t.after(() => {
		db.close();
		rmSync(dir, { recursive: true });
	});
	db.add(sources);
	db.exec("update sources set enabled=0 where id>1");
	db.add(sources);
	assert.equal(db.sources.length, 3);
	assert.equal(db.sources[1].enabled, 0);
	for (const value of ["Safe", "Edit", "Safe"]) {
		const run = db.start("manual", 1);
		const feed = parse(atom.replace("Safe", value), url);
		feed.entries.push(feed.entries[0]);
		db.save(run, 1, feed, 1, {});
		db.finish(run, 1);
	}
	writeFileSync(join(dir, "export"), "blocked");
	flush(db);
	assert.equal(db.all("select * from pending_exports where attempts>0").length, 4);
	unlinkSync(join(dir, "export"));
	rebuild(db);
	assert.equal(db.all("select * from pending_exports").length, 0);
	assert.doesNotMatch(readFileSync(join(dir, "export/documents/1/3.md"), "utf8"), /!\[\[/);
	assert.equal(readFileSync(join(dir, "export/daily/1970-01-01.md"), "utf8").match(/documents/g)?.length, 3);
});
test("redirect resolution pins the approved address and serializes each host", async () => {
	let active = 0,
		peak = 0;
	const resolve = async () => ["8.8.8.8"];
	const stop = new AbortController();
	const send = async (u: URL, address: string) => {
		assert.equal(address, "8.8.8.8");
		assert.equal(u.hostname, "example.org");
		peak = Math.max(peak, ++active);
		await new Promise((r) => setTimeout(r, 5));
		active--;
		return { status: 200, body: atom };
	};
	await Promise.all([1, 2, 3].map(() => download(url, {}, stop.signal, resolve, send)));
	assert.equal(peak, 1);
	await assert.rejects(
		download(url, {}, stop.signal, resolve, async () => ({ status: 301, location: "/forever" })),
		/too many/,
	);
});
test("Atom content wins over summary and a feed with only unidentified items is unusable", () => {
	const body = atom.replace(
		"<summary",
		'<title>Grasping</title><content type="html">&lt;b&gt;Motor&lt;/b&gt;</content><summary',
	);
	const entry = parse(body, url).entries[0];
	assert.equal(entry.title, "Grasping");
	assert.equal(entry.kind, "content");
	assert.equal(entry.body, "Motor");
	assert.equal(parse(atom.replace(/<link[^>]+\/>/, ""), url).entries.length, 0);
});
