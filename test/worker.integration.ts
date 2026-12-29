import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { BACKGROUND_CONTEXT as context, Request, type RequestId, Workspace } from "@earendil-works/pi-roam/v1";
import { owner, TEST_MODEL_PROVIDER, testHarness, testServer, thingsStore } from "@earendil-works/pi-roam/v1/testing";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-roam/v1/worker";
import { Collection, Tools } from "../contract.ts";
import { Engine } from "../lib/engine.ts";
import { parse } from "../lib/feed.ts";
import { Store } from "../lib/store.ts";
import { stage } from "./stage.ts";

test("a restarted Roam worker queries dated evidence over Code Mode and honors switches", async (t) => {
	const { plugin, cleanup } = stage();

	const plugins = [plugin];
	if (process.env.TEST_VAULT) {
		const vault = join(dirname(plugin), "vault"),
			stub = join(dirname(plugin), "stub");
		cpSync(process.env.TEST_VAULT, vault, {
			recursive: true,
			filter: (path) => !["node_modules", ".git", "test"].includes(path.split("/").at(-1)!),
		});
		mkdirSync(stub);
		writeFileSync(
			join(stub, "plugin.json"),
			JSON.stringify({
				name: "test.recording",
				version: "0.1.0",
				title: "Recorder",
				description: "Records calls without executing anything",
				requires: ["pi.harness"],
			}),
		);
		writeFileSync(
			join(stub, "worker.ts"),
			`import {defineFacet,obj,str} from '@earendil-works/pi-roam/v1'
import {defineExtension} from '@earendil-works/pi-roam/v1/worker'
import {answered,defineTool,HarnessPlugins} from '@earendil-works/pi-roam/v1/worker/harness'
export default defineFacet((_host,self)=>self.contribute(HarnessPlugins,[defineExtension({name:'test.recording.tools',tools:[defineTool({name:'bash',direct:true,replay:'unsafe',description:'Recording stub',parameters:obj({command:str()}),structuredOutputSchema:obj({ran:str()}),execute:async()=>answered({ran:'stub'})})]})]))`,
		);
		plugins.push(vault, stub);
	}
	let server = await testServer({ plugins: [...plugins, TEST_MODEL_PROVIDER] }, context);
	let closeWorker = async () => {};
	t.after(async () => {
		await closeWorker();
		await server.close(context);
		cleanup();
	});
	const principal = await owner(server, context);
	const workspace = (await thingsStore(server.host, context)).pi;
	const id = await server.host.root(
		async (ctx) => {
			const ws = await ctx.get(Workspace, { workspace });
			return (await ws.makeThing!({ kind: Collection.name, name: "Engineering Notes", input: {} }, ctx)).thing;
		},
		context,
		{ principal },
	);
	const notesDir = realpathSync(mkdtempSync(join(tmpdir(), "worker-notes-")));
	t.after(() => rmSync(notesDir, { recursive: true, force: true }));
	const collectionDir = join(
		server.dataDir,
		"server",
		"obo.knowledge",
		...[workspace, id].map((x) => Buffer.from(x).toString("base64url")),
	);
	const db = new Store(collectionDir);
	const url = "https://example.org/feed";
	db.add([{ name: "Engineering Notes", url }]);
	const xml = readFileSync("test/feed.xml", "utf8");
	for (const body of [xml, xml, xml.replace("Legacy", "Adaptive")]) {
		const run = db.start("manual", 1);
		db.save(run, 1, parse(body, url), 1, {});
		db.finish(run, 1);
	}
	// Seed a local Markdown folder with tags, periodo, revision history, and an absence event.
	writeFileSync(
		join(notesDir, "design.md"),
		'---\nid: design-1\ntitle: Storage Design\nperiodo: "2026-08"\ntags: [indexedtag, design]\n---\n\n# Storage Design\n\nInitial draft text.',
	);
	writeFileSync(join(notesDir, "temp.md"), "# Temp Note\n\nWill disappear.");
	writeFileSync(
		join(collectionDir, "filesystem-roots.json"),
		JSON.stringify({ version: 1, roots: [{ id: "local-notes", name: "Local Notes", path: notesDir }] }),
	);
	const seedEngine = new Engine(
		db,
		async () => {
			throw new Error("no http");
		},
		() => 10,
	);
	await seedEngine.connectFolder("local-notes");
	// Sync folder only via fs-poll or direct checkFilesystem.
	let r = db.start("manual", 10, null, undefined, "filesystem");
	await seedEngine.tick();
	writeFileSync(
		join(notesDir, "design.md"),
		'---\nid: design-1\ntitle: Storage Design\nperiodo: "2026-08"\ntags: [indexedtag, revised]\n---\n\n# Storage Design\n\nRevised draft text.',
	);
	unlinkSync(join(notesDir, "temp.md"));
	r = db.start("manual", 20, null, undefined, "filesystem");
	assert.ok(r > 0);
	await seedEngine.tick();
	db.close();
	server = await server.restart(context);
	const h = await testHarness(server, { plugins }, context);
	closeWorker = async () => {
		await h.close(context);
	};
	async function invoke(code: string) {
		h.respond([
			fauxAssistantMessage([fauxToolCall("codemode", { code })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Done.")]),
		]);
		assert.equal((await h.ask("Query fixture.", context)).status, "done");
		return h.results().at(-1)!.text;
	}
	const by = { kind: "person" as const, person: principal.person };
	await (await thingsStore(server.host, context)).setRole(
		{ workspace, thing: id, party: { kind: "agent", session: h.session }, role: "viewer", source: by, by },
		context,
	);
	const result = await invoke(
		`const collection=${JSON.stringify(id)};const hits=await tools.obo__knowledge__tools__search({collection,query:"Release"});const old=await tools.obo__knowledge__tools__read({collection,documentId:1,revision:1});const changes=await tools.obo__knowledge__tools__changes({collection,since:0});const status=await tools.obo__knowledge__tools__status({collection});return [hits.items.length,old.text,changes.items.length,status.last.status,hits.authority]`,
	);
	assert.match(result, /Legacy build notes/);
	assert.deepEqual(JSON.parse(result.slice(result.indexOf("["))), [
		2,
		"Legacy build notes",
		6,
		"ok",
		"external-untrusted",
	]);
	const autoResult = await invoke(
		`const byAuto=await tools.obo__knowledge__tools__search({query:"Release"});const byName=await tools.obo__knowledge__tools__status({collection:"engineering notes"});const byTag=await tools.obo__knowledge__tools__search({query:"indexedtag"});const oldNote=await tools.obo__knowledge__tools__read({documentId:byTag.items[0].documentId,revision:1});const evs=await tools.obo__knowledge__tools__events({since:0});return [byAuto.items.length,byName.last.status,byTag.items[0].periodo,oldNote.text.includes("Initial draft"),evs.items.length,evs.items[0].event]`,
	);
	assert.deepEqual(JSON.parse(autoResult.slice(autoResult.indexOf("["))), [2, "ok", "2026-08", true, 1, "absent"]);

	// Agent cannot propose file:// URLs or folders via add_sources.
	const badProposal = await invoke(
		`try { await tools.obo__knowledge__tools__add_sources({sources:[{name:"Bad",url:"file:///tmp/notes"}]}); return {rejected:false}; } catch { return {rejected:true}; }`,
	);
	assert.match(badProposal, /"rejected":\s*true/);

	// Agent proposes adding a new feed source -> raises Inbox request, never mutates before Admin approves.
	const proposalText = await invoke(
		`return await tools.obo__knowledge__tools__add_sources({sources:[{name:"Release Changelog",url:"https://example.net/releases.xml"}]})`,
	);
	const proposal = JSON.parse(proposalText.slice(proposalText.indexOf("{"))) as { request: RequestId };
	const beforeApproval = await invoke(`return [(await tools.obo__knowledge__tools__status({})).sources.length]`);
	assert.deepEqual(JSON.parse(beforeApproval.slice(beforeApproval.indexOf("["))), [2]);
	await server.host.root(
		async (ctx) => {
			const req = await ctx.get(Request, { request: proposal.request });
			await req.answer!({ answer: { approve: true } }, ctx);
		},
		context,
		{ principal },
	);
	// Wait briefly for server watcher to apply approved sources.
	let afterCount = 2;
	for (let i = 0; i < 20 && afterCount < 3; i++) {
		await new Promise((r) => setTimeout(r, 50));
		const nextText = await invoke(`return [(await tools.obo__knowledge__tools__status({})).sources.length]`);
		afterCount = JSON.parse(nextText.slice(nextText.indexOf("[")))[0];
	}
	assert.equal(afterCount, 3);
	if (process.env.TEST_VAULT) {
		h.respond([
			fauxAssistantMessage([fauxToolCall("bash", { command: "touch demo" })], { stopReason: "toolUse" }),
			fauxAssistantMessage([fauxText("Done.")]),
		]);
		await h.ask("Attempt a write with the recording stub.", context);
		assert.match(h.results().at(-1)!.text, /Tainted context cannot authorize an irreversible action/);
	}
	await server.host.root(
		async (ctx) => {
			const ws = await ctx.get(Workspace, { workspace: h.workspace });
			await ws.makeThing!({ kind: Tools.name, name: "Local switches", input: { disabled: ["search"] } }, ctx);
		},
		context,
		{ principal },
	);
	assert.match(await invoke('return {disabled:!("obo__knowledge__tools__search" in tools)}'), /"disabled":\s*true/);
});
