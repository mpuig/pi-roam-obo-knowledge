import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import {
	allow,
	BACKGROUND_CONTEXT,
	constant,
	contribute,
	defineFacet,
	deny,
	type IdOf,
	invalid,
	type RequestId,
	ThingPlace,
	until,
	type WorkspaceId,
} from "@earendil-works/pi-roam/v1";
import { switchesValue } from "@earendil-works/pi-roam/v1/harness";
import {
	RequestOutcomeOf,
	raiseAsServer,
	ServerRuntime,
	serveRequestTypes,
	Things,
	thingServer,
} from "@earendil-works/pi-roam/v1/server";
import { serveToolSwitches } from "@earendil-works/pi-roam/v1/server/harness";
import { AddSources, Attention, Collection, switches, Tools } from "./contract.ts";
import { KnowledgeBridge } from "./lib/bridge.ts";
import { configure, Engine } from "./lib/engine.ts";
import { rebuild } from "./lib/export.ts";
import { type Transport, target } from "./lib/network.ts";
import { Store } from "./lib/store.ts";
import { knowledge } from "./plugin.ts";

const baseSwitches = switchesValue(switches);
const Switches = knowledge.thingValue(Tools, "switches", {
	...baseSwitches,
	version: 2,
	migrate: (old) => {
		const allowed = new Set<string>([...switches, "manage"]);
		return Array.isArray(old) ? old.filter((s): s is string => typeof s === "string" && allowed.has(s)) : [];
	},
});
type Options = { root?: string; transport?: Transport; now?: () => number; interval?: number };
const encode = (value: string) => Buffer.from(value).toString("base64url");
function folders(path: string) {
	return existsSync(path)
		? readdirSync(path, { withFileTypes: true })
				.filter((d) => d.isDirectory() && /^[\w-]+$/.test(d.name))
				.map((d) => Buffer.from(d.name, "base64url").toString())
		: [];
}
export function createServer({ root, transport, now = Date.now, interval = 3000 }: Options = {}) {
	return defineFacet((host, facet) => {
		serveRequestTypes(facet, [Attention, AddSources]);
		serveToolSwitches(host, Tools, switches, Switches);
		const engines = new Map<string, Engine>();
		const trackedAddRequests = new Set<string>();
		function open(base: string, workspace: WorkspaceId, thing: IdOf<typeof Collection>) {
			const path = join(base, encode(workspace), encode(thing));
			let engine = engines.get(path);
			if (!engine) {
				engine = new Engine(new Store(path), transport, now);
				engines.set(path, engine);
			}
			return engine;
		}
		host.serve(
			KnowledgeBridge,
			(_params, _principal, _admitted, objSelf) => {
				const runtime = objSelf.registry(ServerRuntime);
				return {
					trackAddSources: async ({ request, collection, sources }) => {
						const validated: { name: string; url: string }[] = [];
						for (const item of sources) {
							const cleanName = item.name.trim();
							if (!cleanName) throw invalid("args", "Feed name must not be empty.");
							try {
								validated.push({ name: cleanName, url: target(item.url).href });
							} catch {
								throw invalid("args", `Blocked or invalid feed URL: ${item.url}`);
							}
						}
						if (trackedAddRequests.has(request)) return { tracked: true };
						const serverHost = runtime.value.host;
						if (!serverHost) return { tracked: false };
						trackedAddRequests.add(request);
						void serverHost
							.root(async (rootCtx) => {
								try {
									const outcomeRef = await rootCtx.get(RequestOutcomeOf, { request: request as RequestId });
									const settled = await until(outcomeRef.outcome, (v) => v.kind !== "open", rootCtx);
									if (
										settled.kind === "resolved" &&
										typeof settled.result === "object" &&
										settled.result !== null &&
										"approve" in settled.result &&
										settled.result.approve === true
									) {
										const place = await rootCtx.get(ThingPlace, { thing: collection });
										const workspace = place.workspace.value;
										if (!workspace) return;
										const base = root ?? join(runtime.value.dataDir, "server", "obo.knowledge");
										open(base, workspace, collection).db.add(validated);
									}
								} finally {
									trackedAddRequests.delete(request);
								}
							}, BACKGROUND_CONTEXT)
							.catch(() => {
								trackedAddRequests.delete(request);
							});
						return { tracked: true };
					},
				};
			},
			{
				admit: (_params, principal) =>
					principal.kind === "worker" || principal.kind === "server"
						? constant(allow({}))
						: constant(deny("obo.knowledge: workers only")),
			},
		);
		// The host contribution outlives individual readers. Recheck placement before resuming a database on startup.
		contribute(host, knowledge.id("scheduler"), (self) => {
			const runtime = self.registry(ServerRuntime);
			self.onLive(async (ctx) => {
				const base = root ?? join(runtime.value.dataDir, "server", "obo.knowledge");
				const signal = ctx.abortSignal;
				const locate = (thing: IdOf<typeof Collection>) => ctx.get(ThingPlace, { thing });
				const places = new Map<string, Awaited<ReturnType<typeof locate>>>();
				const running = new Map<string, Promise<void>>();
				const monitor = async (workspace: string, thing: IdOf<typeof Collection>) => {
					const place = places.get(thing) ?? (await locate(thing));
					places.set(thing, place);
					if (place.workspace.value !== workspace || signal?.aborted) return;
					const engine = open(base, place.workspace.value, thing);
					await engine.tick(signal);
					if (signal?.aborted || place.workspace.value !== workspace) return;
					const status = engine.status();
					for (const incident of status.incidents) {
						if (incident.notified) continue;
						const source = status.sources.find((s) => s.id === incident.sourceId)!;
						const reason = source.errorCode ?? "incomplete";
						await raiseAsServer(
							await ctx.get(Things, {}),
							Attention,
							{
								workspace: place.workspace.value,
								input: { collection: thing, source: source.name, reason },
								why: `Check failed for ${source.name} (${reason})`,
								by: { kind: "plugin", plugin: knowledge.name, name: "Knowledge" },
								key: `knowledge:${workspace}:${thing}:${incident.id}`,
							},
							ctx,
						);
						engine.db.exec("update incidents set notified=1 where id=?", incident.id);
					}
				};
				try {
					while (!signal?.aborted) {
						for (const workspace of folders(base)) {
							for (const raw of folders(join(base, encode(workspace)))) {
								const key = join(encode(workspace), encode(raw));
								if (running.has(key)) continue;
								const task = monitor(workspace, raw as IdOf<typeof Collection>)
									.catch(() => {
										places.delete(raw);
										if (!signal?.aborted) console.error("Knowledge collection unavailable. Will retry.");
									})
									.finally(() => running.delete(key));
								running.set(key, task);
							}
						}
						await wait(interval, undefined, { signal }).catch(() => {});
					}
				} finally {
					await Promise.allSettled(running.values());
					for (const engine of engines.values()) engine.db.close();
					engines.clear();
				}
			});
		});
		thingServer(host, Collection, {
			implement: ({ self, thing }) => {
				const runtime = self.registry(ServerRuntime);
				const place = self.get(ThingPlace, { thing });
				function current() {
					const workspace = place.workspace.value;
					if (!workspace) throw invalid("args", "Collection unavailable");
					return open(root ?? join(runtime.value.dataDir, "server", "obo.knowledge"), workspace, thing);
				}
				return {
					status: async () => current().status(),
					search: async (args) => {
						try {
							return current().db.search(args);
						} catch {
							throw invalid("args", "Enter words or a closed quoted phrase.");
						}
					},
					read: async (args) => {
						try {
							return current().db.read(args);
						} catch {
							throw invalid("args", "Revision unavailable.");
						}
					},
					changes: async (args) => current().db.changes({ ...args, until: args.until ?? now() + 1 }),
					add: async ({ sources }) => {
						try {
							current().db.add(sources);
							return null;
						} catch {
							throw invalid("args", "Use named public HTTPS feeds, up to 100 sources.");
						}
					},
					toggle: async ({ enabled, sourceId }) => {
						current().db.exec("update sources set enabled=? where id=?", +enabled, sourceId);
						return null;
					},
					schedule: async ({ enabled, time, zone }) => {
						try {
							configure(current().db, enabled, time, zone, now());
							return null;
						} catch {
							throw invalid("args", "Use HH:mm and an IANA time zone.");
						}
					},
					sync: async () => current().db.start("manual", now()),
					rebuild: async () => {
						rebuild(current().db);
						return null;
					},
					directory: async () => {
						const path = join(current().db.root, "export");
						mkdirSync(path, { recursive: true, mode: 0o700 });
						return path;
					},
				};
			},
		});
	});
}
export default createServer();
