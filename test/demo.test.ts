import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "../lib/feed.ts";
import { Store } from "../lib/store.ts";

test("two articles, replay, edit and restart retain historical evidence outside current FTS", (t) => {
	const root = mkdtempSync(join(tmpdir(), "demo-"));
	t.after(() => rmSync(root, { recursive: true }));
	let db = new Store(root);
	const url = "https://example.org/feed";
	db.add([{ name: "Engineering Notes", url }]);
	const xml = readFileSync(new URL("feed.xml", import.meta.url), "utf8");
	for (const body of [xml, xml, xml.replace("Legacy", "Adaptive")]) {
		const run = db.start("manual", Date.UTC(2026, 11, 29, 6));
		db.save(run, 1, parse(body, url), Date.UTC(2026, 11, 29, 6), {});
		db.finish(run, Date.UTC(2026, 11, 29, 6));
	}
	db.close();
	db = new Store(root);
	assert.deepEqual(
		["documents", "versions", "current_fts"].map((table) => db.all(`select * from ${table}`).length),
		[2, 3, 2],
	);
	assert.equal(db.search({ query: "Release" }).items.length, 2);
	assert.equal(db.search({ query: "Legacy" }).items.length, 0);
	assert.equal(db.read({ documentId: 1 }).authority, "external-untrusted");
	assert.equal(db.search({ query: "Release" }).items[0].authority, "external-untrusted");
	assert.equal(db.changes({ since: 0 }).authority, "external-untrusted");
	assert.match(db.read({ documentId: 1, revision: 1 }).text, /Legacy/);
	assert.equal(db.changes({ since: 0 }).items.length, 3);
	console.log(JSON.stringify(db.search({ query: '"adaptive build"' })));
	db.close();
});
