import {
	admin,
	arr,
	bool,
	type IdOf,
	int,
	lit,
	method,
	nul,
	obj,
	opt,
	type Static,
	str,
	union,
	viewer,
} from "@earendil-works/pi-roam/v1";
import { toolSwitches } from "@earendil-works/pi-roam/v1/harness";
import { knowledge } from "./plugin.ts";
export const messages = knowledge.messages({
	en: {
		read: "Read",
		edit: "Manage",
		title: "Knowledge collection",
		view: "Library",
		tools: "Knowledge tools",
		attention: "Feed coverage interrupted",
		addSourcesTitle: "Add feed sources",
		note: "Allow agents to consult collections they can read or propose new sources for approval.",
		hidden: "Knowledge tools are hidden here.",
		search: "Search",
		changes: "Changes",
		events: "Availability events",
		status: "Status",
		evidence: "Read evidence",
		addSources: "Propose sources",
	},
});
export const View = knowledge.view("library");
const id = int({ min: 1 }),
	time = int({ min: 0 }),
	nullableTime = union([time, nul()]),
	nullableText = union([str(), nul()]);
const page = { sourceId: opt(id), limit: opt(int({ min: 1, max: 30 })), cursor: opt(time) };
export const search = { ...page, query: str({ min: 1, max: 256 }) };
export const read = {
	documentId: id,
	revision: opt(id),
	offset: opt(int({ min: 0, max: 100000 })),
	length: opt(int({ min: 1, max: 8000 })),
};
export const changes = { ...page, since: time, until: opt(time) };
export const events = { ...page, since: time, until: opt(time) };
const authority = lit("external-untrusted");
const evidence = {
	authority,
	coverage: str(),
	documentId: id,
	revision: id,
	currentRevision: id,
	title: str({ max: 512 }),
	canonicalUrl: nullableText,
	publishedAt: union([int(), nul()]),
	fetchedAt: time,
	firstSeenAt: time,
	lastSeenAt: time,
	sourceId: id,
	source: str(),
	contentKind: str(),
	truncated: int(),
	periodo: nullableText,
	tags: arr(str({ max: 64 }), { max: 32 }),
	absent: bool(),
};
export const Results = obj({
	authority,
	items: arr(obj({ ...evidence, excerpt: str({ max: 500 }) }), { max: 30 }),
	nextCursor: nullableTime,
	coverage: str(),
});
export const Document = obj({ ...evidence, text: str({ max: 8000 }), nextOffset: nullableTime });
export const Changes = obj({
	authority,
	items: arr(obj(evidence), { max: 30 }),
	nextCursor: nullableTime,
	coverage: str(),
	missing: arr(id, { max: 100 }),
	checks: arr(obj({ status: str(), n: int() })),
	gaps: arr(obj({ gapFrom: time, gapTo: time })),
	gapsTruncated: bool(),
});
export const Events = obj({
	authority,
	items: arr(
		obj({
			id,
			sourceId: id,
			source: str(),
			documentId: id,
			title: str({ max: 512 }),
			event: union([lit("absent"), lit("reappeared")]),
			occurredAt: time,
			day: str(),
		}),
		{ max: 30 },
	),
	nextCursor: nullableTime,
});
const feedSource = { name: str({ min: 1, max: 100 }), url: str({ min: 1, max: 4096 }) };
export const FolderList = obj({
	status: str(),
	roots: arr(
		obj({
			id: str({ min: 1, max: 64 }),
			name: str({ min: 1, max: 100 }),
			exclusions: arr(str({ max: 256 }), { max: 100 }),
			connected: bool(),
		}),
		{ max: 100 },
	),
});
export const FolderPreview = obj({
	rootId: str({ min: 1, max: 64 }),
	name: str({ min: 1, max: 100 }),
	noteCount: int({ min: 0 }),
	exclusions: arr(str({ max: 256 }), { max: 100 }),
	truncated: bool(),
	warning: str(),
});
export const Status = obj({
	settings: obj({
		enabled: int(),
		timezone: str(),
		localTime: str(),
		nextDueAt: nullableTime,
		gapFrom: nullableTime,
		gapTo: nullableTime,
		fsPollEnabled: int(),
		fsPollIntervalMinutes: int(),
		fsPollNextDueAt: nullableTime,
		fsPollGapFrom: nullableTime,
		fsPollGapTo: nullableTime,
	}),
	last: union([
		obj({ id, trigger: str(), slotKey: nullableText, startedAt: time, finishedAt: nullableTime, status: str() }),
		nul(),
	]),
	sources: arr(
		obj({
			id,
			name: str({ min: 1, max: 100 }),
			kind: union([lit("feed"), lit("filesystem")]),
			url: nullableText,
			rootId: nullableText,
			enabled: int(),
			lastAttemptAt: nullableTime,
			lastSuccessAt: nullableTime,
			errorCode: nullableText,
			authStatus: nullableText,
			pendingRemovalToken: nullableText,
			pendingRemovalCount: int(),
		}),
		{ max: 100 },
	),
	progress: arr(
		obj({
			sourceId: id,
			attempt: int(),
			status: str(),
			added: int(),
			changed: int(),
			skipped: int(),
			error: nullableText,
			retryAt: nullableTime,
		}),
		{ max: 100 },
	),
	incidents: arr(
		obj({ id, sourceId: id, startedAt: time, lastFailure: time, recoveredAt: nullableTime, notified: int() }),
		{ max: 100 },
	),
	exports: obj({ pending: int(), lastError: nullableText }),
});
export type Snapshot = Static<typeof Status>;
export const Collection = knowledge.thing("collection", {
	version: 1,
	make: { atLeast: admin },
	placeAtLeast: admin,
	state: {},
	methods: {
		status: method(obj({}), Status),
		search: method(obj(search), Results),
		read: method(obj(read), Document),
		changes: method(obj(changes), Changes),
		events: method(obj(events), Events),
		add: method(obj({ sources: arr(obj(feedSource), { min: 1, max: 100 }) })),
		toggle: method(obj({ sourceId: id, enabled: bool() })),
		schedule: method(obj({ enabled: bool(), time: str({ max: 5 }), zone: str({ max: 80 }) })),
		sync: method(obj({}), id),
		rebuild: method(),
		directory: method(obj({}), str()),
		listFolders: method(obj({}), FolderList),
		previewFolder: method(obj({ rootId: str({ min: 1, max: 64 }) }), FolderPreview),
		connectFolder: method(obj({ rootId: str({ min: 1, max: 64 }) }), id),
		disconnectFolder: method(obj({ sourceId: id })),
		confirmRemovals: method(obj({ sourceId: id, token: str({ min: 1, max: 128 }) })),
		configurePolling: method(obj({ enabled: bool(), intervalMinutes: int({ min: 1, max: 1440 }) })),
	},
	ticks: {
		consult: {
			label: messages.message("read"),
			gives: ["status", "search", "read", "changes", "events"],
			atLeast: viewer,
		},
		edit: {
			label: messages.message("edit"),
			for: "people",
			gives: [
				"consult",
				"add",
				"toggle",
				"schedule",
				"sync",
				"rebuild",
				"directory",
				"listFolders",
				"previewFolder",
				"connectFolder",
				"disconnectFolder",
				"confirmRemovals",
				"configurePolling",
			],
			atLeast: admin,
		},
	},
	input: obj({}),
});
export const CollectionId = str<IdOf<typeof Collection>>({ min: 1, max: 256 });
export const switches = ["status", "search", "read", "changes", "events", "add_sources"] as const;
export const Tools = knowledge.thing("tools", toolSwitches(switches, "Knowledge tools"));
export const Attention = knowledge.request("attention", {
	version: 1,
	input: obj({ collection: CollectionId, source: str({ max: 100 }), reason: str({ max: 100 }) }),
	answer: obj({ acknowledged: bool() }),
	answeredBy: { atLeast: admin },
	title: messages.message("attention"),
	describe: ({ source, reason }) => `Feed check incomplete for ${source} (${reason})`,
	waiting: "Waiting for an administrator to acknowledge the coverage gap",
});
export const AddSources = knowledge.request("add-sources", {
	version: 1,
	input: obj({
		collection: CollectionId,
		collectionName: str({ max: 200 }),
		sources: arr(obj(feedSource), { min: 1, max: 100 }),
	}),
	answer: obj({ approve: bool() }),
	answeredBy: { atLeast: admin },
	raisedBy: "agents",
	workerRaise: true,
	title: messages.message("addSourcesTitle"),
	describe: ({ collectionName, sources }) => {
		const preview = sources
			.slice(0, 3)
			.map((s) => s.name)
			.join(", ");
		const more = sources.length > 3 ? ` +${sources.length - 3} more` : "";
		return `Add ${sources.length} feed${sources.length === 1 ? "" : "s"} to ${collectionName}: ${preview}${more}`;
	},
	waiting: "Waiting for an administrator to approve adding these feed sources",
});
