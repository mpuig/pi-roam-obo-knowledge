import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { configure, Engine } from "../lib/engine.ts";
import { parse } from "../lib/feed.ts";
import type { Reply } from "../lib/network.ts";
import { civil } from "../lib/schedule.ts";
import { Store } from "../lib/store.ts";

const xml = readFileSync(new URL("feed.xml", import.meta.url), "utf8");
const url = "https://example.org/a";
function open(t: TestContext) {
	const root = mkdtempSync(join(tmpdir(), "clock-"));
	const db = new Store(root);
	db.add([{ name: "A", url }]);
	t.after(() => {
		db.close();
		rmSync(root, { recursive: true });
	});
	return db;
}
test("Madrid skipped and repeated minutes, manual exclusion and one catchup after three days", async (t) => {
	assert.equal(civil("2026-03-29", "02:30", "Europe/Madrid"), Date.parse("2026-03-29T01:00Z"));
	assert.equal(civil("2026-10-25", "02:30", "Europe/Madrid"), Date.parse("2026-10-25T00:30Z"));
	const db = open(t);
	let now = Date.parse("2026-12-01T04:00Z");
	configure(db, true, "07:00", "Europe/Madrid", now);
	const e = new Engine(
		db,
		async () => ({ status: 200, body: xml }),
		() => now,
	);
	now += 3 * 86400000;
	assert.equal(db.start("manual", now), db.start("manual", now));
	await e.tick();
	assert.equal(db.settings.nextDueAt, Date.parse("2026-12-01T06:00Z"));
	await e.tick();
	await e.tick();
	assert.equal(db.all("select * from runs").length, 2);
	assert.ok(db.settings.gapFrom);
	assert.equal(db.settings.nextDueAt, Date.parse("2026-12-04T06:00Z"));
});
test("conditional requests, partial validators, retry-after, two retries, repeated failure, recovery and relapse", async (t) => {
	const db = open(t);
	let now = 1;
	let reply: Reply = { status: 200, body: xml, etag: "one", lastModified: "date" };
	let sent = {};
	const e = new Engine(
		db,
		async (_, headers) => {
			sent = headers;
			return reply;
		},
		() => now,
	);
	async function sync(r: Reply) {
		reply = r;
		db.start("manual", now);
		await e.tick();
		return e.status().last?.status;
	}
	assert.equal(await sync(reply), "ok");
	assert.equal(await sync({ status: 304 }), "ok");
	assert.deepEqual(sent, { "If-None-Match": "one", "If-Modified-Since": "date" });
	assert.equal(await sync({ status: 429, retryAfter: "120" }), "running");
	now += 60000;
	await e.tick();
	assert.equal(e.status().progress[0].attempt, 1);
	now += 60000;
	await e.tick();
	reply = { status: 408 };
	now += 300000;
	await e.tick();
	assert.equal(e.status().last?.status, "failed");
	assert.equal(e.status().progress[0].attempt, 3);
	assert.equal(await sync({ status: 200, body: "<rss>" }), "failed");
	assert.equal(db.all("select * from incidents").length, 1);
	assert.equal(
		await sync({
			status: 200,
			body: xml.replace("</channel>", "<item><title>X</title></item></channel>"),
			etag: "two",
		}),
		"partial",
	);
	assert.equal(db.sources[0].etag, "one");
	assert.equal(await sync({ status: 200, body: xml }), "ok");
	assert.equal(await sync({ status: 403 }), "failed");
	assert.equal(db.all("select * from incidents").length, 2);
	assert.equal(db.search({ query: "Release" }).items.length, 2);
});
test("lease takeover resumes only incomplete sources and fences stale writer", async (t) => {
	const db = open(t);
	db.add([{ name: "B", url: "https://example.net/b" }]);
	const id = db.start("manual", 1);
	db.save(id, 1, parse(xml, url), 1, {});
	const second = new Store(db.root);
	let calls = 0,
		now = 100;
	const e = new Engine(
		second,
		async () => {
			calls++;
			return { status: 200, body: xml };
		},
		() => now,
	);
	await e.tick();
	assert.equal(calls, 0);
	now = 70000;
	await e.tick();
	assert.equal(calls, 1);
	assert.equal(e.status().last?.status, "ok");
	assert.throws(() => db.save(id, 2, parse(xml, url), now, {}));
	second.close();
});
test("newly enabled sources prevent false complete coverage, including filtered searches", async (t) => {
	const db = open(t);
	const e = new Engine(
		db,
		async () => ({ status: 200, body: xml }),
		() => 100,
	);
	db.start("manual", 100);
	await e.tick();
	db.add([{ name: "B", url: "https://example.net/b" }]);
	assert.equal(db.search({ query: "Release", sourceId: 2 }).coverage, "unknown");
	assert.equal(db.changes({ since: 0 }).coverage, "partial");
	assert.equal(db.changes({ since: 0, sourceId: 1 }).coverage, "ok");
	assert.equal(db.changes({ since: 100, until: 101 }).items.length, 2);
	assert.equal(db.changes({ since: 0, until: 100 }).items.length, 0);
});
test("timeouts retry twice while other sources remain searchable, oversized feeds preserve state", async (t) => {
	const db = open(t);
	db.add([{ name: "B", url: "https://example.net/b" }]);
	let now = 1;
	let fail = false;
	const e = new Engine(
		db,
		async (u) => {
			if (fail && u === url) throw new DOMException("secret body", "TimeoutError");
			return { status: 200, body: fail ? "a".repeat(5242881) : xml };
		},
		() => now,
	);
	db.start("manual", now);
	await e.tick();
	fail = true;
	db.start("manual", now);
	await e.tick();
	assert.equal(e.status().progress[0].error, "timeout");
	assert.equal(e.status().progress[1].error, "feed too large");
	assert.equal(db.search({ query: "Release" }).items.length, 4);
	for (const delta of [60000, 300000]) {
		now += delta;
		await e.tick();
	}
	assert.equal(e.status().last?.status, "failed");
	assert.deepEqual(
		e.status().progress.map((r) => r.attempt),
		[3, 1],
	);
	assert.equal(db.all("select * from versions").length, 4);
});
test("manual runs are idle without enabled sources, and FTS pagination is stable for tied scores", async (t) => {
	const db = open(t);
	const e = new Engine(
		db,
		async () => ({ status: 200, body: xml }),
		() => 100,
	);
	db.exec("update sources set enabled=0");
	db.start("manual", 100);
	await e.tick();
	assert.equal(e.status().last?.status, "idle");
	db.exec("update sources set enabled=1");
	const run = db.start("manual", 100);
	const body =
		'<rss version="2.0"><channel>' +
		Array.from(
			{ length: 201 },
			(_, i) =>
				`<item><title>Common release</title><guid>${i}</guid><description>${"x".repeat(i === 0 ? 8100 : 5)}</description></item>`,
		).join("") +
		"</channel></rss>";
	db.save(run, 1, parse(body, url), 100, {});
	db.finish(run, 100);
	assert.equal(e.status().progress[0].skipped, 1);
	const first = db.search({ query: '"common release"' });
	assert.equal(first.items.length, 10);
	assert.equal(db.search({ query: '"common release"', cursor: first.nextCursor! }).items[0].documentId, 11);
	assert.equal(db.read({ documentId: 1 }).nextOffset, 8000);
	assert.equal(db.read({ documentId: 1, offset: 8000 }).text.length, 100);
	assert.throws(() => db.search({ query: '"unclosed' }));
});
test("a stopped facet aborts downloads and leaves recoverable work without a false incident", async (t) => {
	const db = open(t);
	const controller = new AbortController();
	const e = new Engine(
		db,
		async (_url, _headers, signal) => {
			controller.abort();
			signal.throwIfAborted();
			return { status: 200, body: xml };
		},
		() => 10,
	);
	db.start("manual", 10);
	await e.tick(controller.signal);
	assert.equal(e.status().last?.status, "running");
	assert.equal(e.status().incidents.length, 0);
	assert.equal(db.all("select * from versions").length, 0);
});
test("concurrency stays bounded and committed results are visible during another download", async (t) => {
	const db = open(t);
	db.add(Array.from({ length: 5 }, (_, i) => ({ name: "Other", url: `https://${i}.example.net/b` })));
	const gate = Promise.withResolvers<void>();
	let peak = 0,
		active = 0;
	const e = new Engine(
		db,
		async (u) => {
			peak = Math.max(peak, ++active);
			if (u !== url) await gate.promise;
			active--;
			return { status: 200, body: xml };
		},
		() => 10,
	);
	db.start("manual", 10);
	const sync = e.tick();
	await new Promise((r) => setImmediate(r));
	assert.equal(db.search({ query: "Release" }).items.length, 2);
	assert.equal(e.status().last?.status, "running");
	gate.resolve();
	await sync;
	assert.equal(peak, 3);
	assert.equal(db.search({ query: "Release", limit: 30 }).items.length, 12);
});
test("a source without any usable identifiers cannot establish coverage", async (t) => {
	const db = open(t);
	const e = new Engine(
		db,
		async () => ({
			status: 200,
			body: '<rss version="2.0"><channel><item><title>Missing key</title></item></channel></rss>',
		}),
		() => 1,
	);
	db.start("manual", 1);
	await e.tick();
	assert.equal(e.status().last?.status, "failed");
	assert.equal(e.status().progress[0].skipped, 1);
});
