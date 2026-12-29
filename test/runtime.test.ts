import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context, RequestInbox } from "@earendil-works/pi-roam/v1";
import { kindServer } from "@earendil-works/pi-roam/v1/testing";
import { Collection } from "../contract.ts";
import { createServer } from "../server.ts";

test("server keeps checking after release, enforces viewer access, isolates collections and deduplicates Inbox", async (t) => {
	const root = mkdtempSync(join(tmpdir(), "roam-"));
	let now = Date.parse("2026-12-29T05:00Z"),
		calls = 0;
	const server = createServer({
		root,
		now: () => now,
		interval: 20,
		transport: async () => {
			calls++;
			return calls === 1
				? { status: 200, body: readFileSync(new URL("feed.xml", import.meta.url), "utf8") }
				: { status: 403 };
		},
	});
	const k = await kindServer(
		{ name: "obo.knowledge", root: fileURLToPath(new URL("../", import.meta.url)), server },
		Collection,
		context,
	);
	t.after(async () => {
		await k.close();
		rmSync(root, { recursive: true });
	});
	const admin = await k.person("Admin"),
		reader = await k.person("Reader");
	await k.role(k.pi, k.pi, { kind: "person", person: admin.person }, "admin");
	const a = await k.thingIn(k.pi, "Engineering Notes", {}),
		b = await k.thingIn(k.pi, "Space", {});
	for (const id of [a, b]) {
		await k.role(k.pi, id, { kind: "person", person: admin.person }, "admin");
		await k.role(k.pi, id, { kind: "person", person: reader.person }, "viewer");
	}
	await k.holding(admin, k.pi, a, async (ref, ctx) => {
		await ref.add!({ sources: [{ name: "Engineering Notes", url: "https://example.org/feed" }] }, ctx);
		await ref.schedule!({ enabled: true, time: "07:00", zone: "Europe/Madrid" }, ctx);
	});
	async function advance() {
		now += 86400000;
		const before = calls;
		for (let i = 0; i < 100 && calls === before; i++) await wait(30);
		assert.equal(calls, before + 1, JSON.stringify(k.world.errors));
	}
	await advance();
	await k.holding(reader, k.pi, a, async (ref, ctx) => {
		assert.equal(ref.sync, undefined);
		assert.equal(ref.add, undefined);
		assert.equal((await ref.search!({ query: "Release" }, ctx)).items.length, 2);
		assert.match((await ref.read!({ documentId: 1 }, ctx)).text, /Legacy/);
		assert.equal((await ref.changes!({ since: 0 }, ctx)).items.length, 2);
	});
	await k.holding(reader, k.pi, b, async (ref, ctx) =>
		assert.equal((await ref.search!({ query: "Release" }, ctx)).items.length, 0),
	);
	await advance();
	await advance();
	await wait(80);
	const page = await k.host.root(
		async (ctx) => (await ctx.get(RequestInbox, {})).actionablePage({ limit: 20 }, ctx),
		context,
		{ principal: admin },
	);
	assert.equal(page.rows.filter((row) => row.type === "obo.knowledge.attention").length, 1);
});

test("folder RPCs enforce Admin-only mutations and isolate collections across workspaces", async (t) => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "roam-fs-")));
	const root = join(base, "data");
	const notesDir = join(base, "notes");
	mkdirSync(notesDir, { recursive: true });
	writeFileSync(join(notesDir, "guide.md"), "---\nid: guide-1\ntags: [handbook]\n---\n\n# Guide\n\nLocal note.");

	const now = Date.parse("2026-12-29T08:00Z");
	const server = createServer({
		root,
		now: () => now,
		interval: 20,
		transport: async () => {
			throw new Error("HTTP transport must not be called");
		},
	});
	const k = await kindServer(
		{ name: "obo.knowledge", root: fileURLToPath(new URL("../", import.meta.url)), server },
		Collection,
		context,
	);
	t.after(async () => {
		await k.close();
		rmSync(base, { recursive: true, force: true });
	});
	const admin = await k.person("Admin"),
		reader = await k.person("Reader");
	await k.role(k.pi, k.pi, { kind: "person", person: admin.person }, "admin");
	const a = await k.thingIn(k.pi, "Local Docs", {}),
		b = await k.thingIn(k.pi, "Other Docs", {});
	for (const id of [a, b]) {
		await k.role(k.pi, id, { kind: "person", person: admin.person }, "admin");
		await k.role(k.pi, id, { kind: "person", person: reader.person }, "viewer");
	}

	// Place manifest ONLY inside collection A's private directory.
	const colADir = join(root, Buffer.from(k.pi).toString("base64url"), Buffer.from(a).toString("base64url"));
	mkdirSync(colADir, { recursive: true });
	writeFileSync(
		join(colADir, "filesystem-roots.json"),
		JSON.stringify({ version: 1, roots: [{ id: "handbook", name: "Handbook", path: notesDir }] }),
	);

	// Viewer cannot access any Admin folder mutation methods.
	await k.holding(reader, k.pi, a, async (ref) => {
		assert.equal(ref.listFolders, undefined);
		assert.equal(ref.previewFolder, undefined);
		assert.equal(ref.connectFolder, undefined);
		assert.equal(ref.disconnectFolder, undefined);
		assert.equal(ref.confirmRemovals, undefined);
		assert.equal(ref.configurePolling, undefined);
	});

	// Collection B sees 0 authorized folders (isolated from A's manifest).
	await k.holding(admin, k.pi, b, async (ref, ctx) => {
		const listed = await ref.listFolders!({}, ctx);
		assert.equal(listed.status, "missing");
		assert.equal(listed.roots.length, 0);
	});

	// Admin previews, connects, and syncs folder in collection A.
	await k.holding(admin, k.pi, a, async (ref, ctx) => {
		const listed = await ref.listFolders!({}, ctx);
		assert.equal(listed.roots.length, 1);
		const preview = await ref.previewFolder!({ rootId: "handbook" }, ctx);
		assert.equal(preview.noteCount, 1);
		await ref.connectFolder!({ rootId: "handbook" }, ctx);
		await ref.sync!({}, ctx);
	});

	// Wait for background tick to finish syncing the folder.
	let found = 0;
	for (let i = 0; i < 50 && found === 0; i++) {
		await wait(30);
		await k.holding(reader, k.pi, a, async (ref, ctx) => {
			found = (await ref.search!({ query: "handbook" }, ctx)).items.length;
		});
	}
	assert.equal(found, 1);
	await k.holding(reader, k.pi, b, async (ref, ctx) => {
		assert.equal((await ref.search!({ query: "handbook" }, ctx)).items.length, 0);
	});
});
