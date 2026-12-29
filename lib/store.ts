import { createHash, randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type { parse } from "./feed.ts";
import type { ScanResult } from "./filesystem.ts";
import { limits, target } from "./network.ts";
import { migrate } from "./schema.ts";

export type Source = {
	id: number;
	name: string;
	kind: "feed" | "filesystem";
	url: string | null;
	rootId: string | null;
	rootPath: string | null;
	rootIdentity: string | null;
	excludeJson: string | null;
	enabled: number;
	etag: string | null;
	lastModified: string | null;
	lastAttemptAt: number | null;
	lastSuccessAt: number | null;
	errorCode: string | null;
	authStatus: string | null;
	pendingRemovalToken: string | null;
	pendingRemovalCount: number;
	pendingRemovalKeysJson: string | null;
};
export type Settings = {
	enabled: number;
	timezone: string;
	localTime: string;
	nextDueAt: number | null;
	gapFrom: number | null;
	gapTo: number | null;
	fsPollEnabled: number;
	fsPollIntervalMinutes: number;
	fsPollNextDueAt: number | null;
	fsPollGapFrom: number | null;
	fsPollGapTo: number | null;
};
export type Run = {
	id: number;
	status: string;
	startedAt: number;
	finishedAt: number | null;
	slotKey: string | null;
	owner: string;
	leaseUntil: number;
};
export type Evidence = {
	authority: "external-untrusted";
	coverage: string;
	documentId: number;
	revision: number;
	title: string;
	canonicalUrl: string | null;
	publishedAt: number | null;
	fetchedAt: number;
	firstSeenAt: number;
	lastSeenAt: number;
	sourceId: number;
	source: string;
	contentKind: string;
	truncated: number;
	currentRevision: number;
	periodo: string | null;
	tags: string[];
	absent: boolean;
};
export type AvailabilityEvent = {
	id: number;
	sourceId: number;
	source: string;
	documentId: number;
	title: string;
	event: "absent" | "reappeared";
	occurredAt: number;
	day: string;
};

type RawEvidenceRow = Omit<Evidence, "tags" | "absent"> & {
	tagsJson: string | null;
	absent: number;
};

function parseTagsJson(raw: string | null): string[] {
	if (!raw) return [];
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.filter((t): t is string => typeof t === "string") : [];
	} catch {
		return [];
	}
}

function toEvidence<T extends RawEvidenceRow>(
	row: T,
): Omit<T, "tagsJson" | "absent"> & {
	tags: string[];
	absent: boolean;
} {
	const { tagsJson, absent, ...rest } = row;
	return {
		...rest,
		tags: parseTagsJson(tagsJson),
		absent: Boolean(absent),
	};
}

const fields =
	"'external-untrusted' authority,coalesce((select status from source_runs sr where sr.runId=v.runId and sr.sourceId=d.sourceId),'ok') coverage,v.documentId,v.revision,v.title,v.canonicalUrl,v.publishedAt,v.fetchedAt,d.firstSeenAt,d.lastSeenAt,d.sourceId,s.name source,v.contentKind,v.truncated,c.revision currentRevision,v.periodo,v.tagsJson,d.absent";
const joins = " join sources s on s.id=d.sourceId join versions c on c.id=d.currentVersionId ";
export class Store {
	db: DatabaseSync;
	root: string;
	owner = randomUUID();
	constructor(root: string) {
		this.root = root;
		mkdirSync(root, { recursive: true, mode: 0o700 });
		this.db = new DatabaseSync(join(root, "collection.sqlite"));
		try {
			migrate(this.db);
		} catch (error) {
			this.db.close();
			throw error;
		}
	}
	close() {
		this.db.close();
	}
	all<T = Record<string, unknown>>(sql: string, ...args: SQLInputValue[]) {
		return this.db.prepare(sql).all(...args) as T[];
	}
	exec(sql: string, ...args: SQLInputValue[]) {
		return this.db.prepare(sql).run(...args);
	}
	atomic<T>(fn: () => T) {
		this.db.exec("BEGIN IMMEDIATE");
		try {
			const result = fn();
			this.db.exec("COMMIT");
			return result;
		} catch (e) {
			this.db.exec("ROLLBACK");
			throw e;
		}
	}
	get settings() {
		return this.all<Settings>("select * from settings")[0];
	}
	get sources() {
		return this.all<Source>("select * from sources order by id");
	}
	add(list: { name: string; url: string }[]) {
		this.atomic(() => {
			for (const { name, url } of list) {
				if (!name.trim() || target(url).href.length > 4096) throw Error("Invalid source");
				this.exec("insert or ignore into sources(name,url,kind) values(?,?,'feed')", name.trim(), target(url).href);
			}
			if (this.sources.length > limits.sources) throw Error("Maximum 100 sources");
		});
	}
	connectFolder({
		rootId,
		name,
		rootPath,
		rootIdentity,
		exclude,
	}: {
		rootId: string;
		name: string;
		rootPath: string;
		rootIdentity: string;
		exclude: string[];
	}): number {
		return this.atomic(() => {
			if (this.sources.length >= limits.sources) throw Error("Maximum 100 sources");
			const existing = this.all<{ id: number }>("select id from sources where rootId=?", rootId)[0];
			if (existing) throw Error("Folder already connected");
			const id = Number(
				this.exec(
					"insert into sources(name,url,kind,rootId,rootPath,rootIdentity,excludeJson,enabled,authStatus) values(?,null,'filesystem',?,?,?,?,1,'ok')",
					name.trim(),
					rootId,
					rootPath,
					rootIdentity,
					JSON.stringify(exclude),
				).lastInsertRowid,
			);
			return id;
		});
	}
	disconnectFolder(sourceId: number) {
		this.atomic(() => {
			const row = this.all<{ kind: string }>("select kind from sources where id=?", sourceId)[0];
			if (!row || row.kind !== "filesystem") throw Error("Folder not found");
			this.exec(
				"update sources set enabled=0,authStatus='disconnected',rootId=null,rootPath=null,rootIdentity=null,pendingRemovalToken=null,pendingRemovalCount=0,pendingRemovalKeysJson=null,errorCode=null where id=?",
				sourceId,
			);
		});
	}
	start(trigger: string, now: number, slot: string | null = null, next?: number, kindFilter?: "filesystem") {
		return this.atomic(() => {
			const active = this.all<Run>("select * from runs where status='running'")[0];
			if (active) return active.id;
			let gap: number | null = null;
			if (trigger === "daily" && slot && next) {
				const due = this.settings.nextDueAt;
				if (due === null || due > now) return 0;
				if (due < Number(slot) || now - due >= 60000) {
					gap = due;
					this.exec("update settings set gapFrom=?,gapTo=?", due, now);
				}
				this.exec("update settings set nextDueAt=?", next);
				if (this.all("select id from runs where slotKey=?", slot).length) return 0;
				// If filesystem polling is also due right now, advance it so we scan once.
				const pollDue = this.settings.fsPollNextDueAt;
				if (this.settings.fsPollEnabled && pollDue !== null && pollDue <= now) {
					this.exec("update settings set fsPollNextDueAt=?", now + this.settings.fsPollIntervalMinutes * 60_000);
				}
			} else if (trigger === "fs-poll") {
				const s = this.settings;
				if (!s.fsPollEnabled || s.fsPollNextDueAt === null || s.fsPollNextDueAt > now) return 0;
				const intervalMs = Math.max(1, s.fsPollIntervalMinutes) * 60_000;
				if (now - s.fsPollNextDueAt >= intervalMs) {
					this.exec("update settings set fsPollGapFrom=?,fsPollGapTo=?", s.fsPollNextDueAt, now);
				}
				this.exec("update settings set fsPollNextDueAt=?", now + intervalMs);
				const hasFolders = this.all("select 1 from sources where enabled=1 and kind='filesystem' limit 1").length;
				if (!hasFolders) return 0;
			}
			const id = Number(
				this.exec(
					"insert into runs(trigger,startedAt,status,owner,leaseUntil,slotKey) values(?,?,'running',?,?,?)",
					trigger,
					now,
					this.owner,
					now + 60000,
					slot,
				).lastInsertRowid,
			);
			if (gap !== null) this.exec("update runs set gapFrom=? where id=?", gap, id);
			if (kindFilter === "filesystem") {
				this.exec(
					"insert into source_runs(runId,sourceId,day) select ?,id,? from sources where enabled=1 and kind='filesystem'",
					id,
					this.day(now),
				);
			} else {
				this.exec(
					"insert into source_runs(runId,sourceId,day) select ?,id,? from sources where enabled=1",
					id,
					this.day(now),
				);
			}
			return id;
		});
	}
	day(now: number) {
		return new Intl.DateTimeFormat("sv-SE", { timeZone: this.settings.timezone }).format(now);
	}
	save(
		run: number,
		source: number,
		feed: ReturnType<typeof parse>,
		now: number,
		headers: { etag?: string; lastModified?: string },
	) {
		this.atomic(() => {
			this.fence(run);
			let added = 0,
				changed = 0;
			const day = this.day(now);
			for (const e of feed.entries) {
				const hash = createHash("sha256")
					.update(JSON.stringify([e.title, e.body, e.kind, e.url, e.publishedAt]))
					.digest("hex");
				const doc = this.db
					.prepare(
						"insert into documents(sourceId,externalKey,firstSeenAt,lastSeenAt) values(?,?,?,?) on conflict(sourceId,externalKey) do update set lastSeenAt=excluded.lastSeenAt returning id,currentVersionId",
					)
					.get(source, e.key, now, now)!;
				const prev = this.all<{ hash: string; revision: number }>(
					"select hash,revision from versions where id=?",
					doc.currentVersionId,
				)[0];
				if (prev?.hash === hash) continue;
				if (prev) changed++;
				else added++;
				const id = this.exec(
					"insert into versions(documentId,revision,title,canonicalUrl,publishedAt,fetchedAt,bodyText,contentKind,hash,runId,day,truncated) values(?,?,?,?,?,?,?,?,?,?,?,?)",
					doc.id,
					(prev?.revision ?? 0) + 1,
					e.title,
					e.url,
					e.publishedAt,
					now,
					e.body,
					e.kind,
					hash,
					run,
					day,
					+e.truncated,
				).lastInsertRowid;
				this.exec("update documents set currentVersionId=? where id=?", id, doc.id);
				this.exec("delete from current_fts where rowid=?", doc.id);
				this.exec("insert into current_fts(rowid,title,body,tags) values(?,?,?,?)", doc.id, e.title, e.body, "");
				this.queue(String(id));
			}
			this.queue(day);
			const prior = this.all<{ day: string }>(
				"select day from source_runs where sourceId=? and runId=?",
				source,
				run,
			)[0];
			if (prior?.day && prior.day !== day) this.queue(prior.day);
			this.exec(
				"update source_runs set status=?,added=?,changed=?,skipped=?,day=?,checkedAt=?,retryAt=null,error=? where runId=? and sourceId=?",
				feed.partial ? (feed.entries.length ? "partial" : "failed") : "ok",
				added,
				changed,
				feed.skipped,
				day,
				now,
				feed.partial ? "incomplete" : null,
				run,
				source,
			);
			this.incident(source, now, feed.partial);
			if (!feed.partial)
				this.exec(
					"update sources set etag=?,lastModified=?,lastSuccessAt=?,errorCode=null where id=?",
					headers.etag ?? null,
					headers.lastModified ?? null,
					now,
					source,
				);
			else this.exec("update sources set errorCode='incomplete' where id=?", source);
		});
	}
	saveFilesystem(run: number, source: number, scan: ScanResult, now: number) {
		this.atomic(() => {
			this.fence(run);
			let added = 0,
				changed = 0;
			const day = this.day(now);
			const seenKeys = new Set<string>();

			for (const note of scan.notes) {
				seenKeys.add(note.externalKey);
				const existing = this.all<{ id: number; currentVersionId: number | null; absent: number }>(
					"select id,currentVersionId,absent from documents where sourceId=? and externalKey=?",
					source,
					note.externalKey,
				)[0];
				let docId: number;
				let prevVersionId: number | null = null;
				const wasAbsent = existing?.absent === 1;
				if (existing) {
					docId = existing.id;
					prevVersionId = existing.currentVersionId;
					this.exec("update documents set lastSeenAt=?,locator=?,absent=0 where id=?", now, note.locator, docId);
				} else {
					docId = Number(
						this.exec(
							"insert into documents(sourceId,externalKey,firstSeenAt,lastSeenAt,absent,locator) values(?,?,?,?,0,?)",
							source,
							note.externalKey,
							now,
							now,
							note.locator,
						).lastInsertRowid,
					);
				}

				if (wasAbsent) {
					this.exec(
						"insert into availability_events(sourceId,documentId,runId,event,occurredAt,day) values(?,?,?,'reappeared',?,?)",
						source,
						docId,
						run,
						now,
						day,
					);
				}

				const prev = prevVersionId
					? this.all<{ hash: string; revision: number; title: string; bodyText: string; tagsJson: string | null }>(
							"select hash,revision,title,bodyText,tagsJson from versions where id=?",
							prevVersionId,
						)[0]
					: undefined;

				const tagsText = note.tags.join(" ");
				if (prev?.hash === note.hash) {
					if (wasAbsent) {
						this.exec("delete from current_fts where rowid=?", docId);
						this.exec(
							"insert into current_fts(rowid,title,body,tags) values(?,?,?,?)",
							docId,
							note.title,
							note.body,
							tagsText,
						);
					}
					continue;
				}
				if (prev) changed++;
				else added++;
				const versionId = Number(
					this.exec(
						"insert into versions(documentId,revision,title,canonicalUrl,publishedAt,fetchedAt,bodyText,contentKind,hash,runId,day,truncated,periodo,tagsJson) values(?,?,?,null,null,?,?,'markdown',?,?,?,0,?,?)",
						docId,
						(prev?.revision ?? 0) + 1,
						note.title,
						now,
						note.body,
						note.hash,
						run,
						day,
						note.periodo,
						JSON.stringify(note.tags),
					).lastInsertRowid,
				);
				this.exec("update documents set currentVersionId=? where id=?", versionId, docId);
				this.exec("delete from current_fts where rowid=?", docId);
				this.exec(
					"insert into current_fts(rowid,title,body,tags) values(?,?,?,?)",
					docId,
					note.title,
					note.body,
					tagsText,
				);
				this.queue(String(versionId));
			}

			let pendingConfirmation = false;
			if (!scan.partial) {
				const activeDocs = this.all<{ id: number; externalKey: string }>(
					"select id,externalKey from documents where sourceId=? and absent=0",
					source,
				);
				const missingDocs = activeDocs.filter((d) => !seenKeys.has(d.externalKey));
				if (missingDocs.length === 0) {
					this.exec(
						"update sources set pendingRemovalToken=null,pendingRemovalCount=0,pendingRemovalKeysJson=null where id=?",
						source,
					);
				} else if (activeDocs.length > 0 && (seenKeys.size === 0 || missingDocs.length > activeDocs.length / 2)) {
					// Mass-removal protection: require explicit Admin confirmation bound to this exact missing set.
					pendingConfirmation = true;
					const missingIds = missingDocs.map((d) => d.id).sort((a, b) => a - b);
					const keysJson = JSON.stringify(missingIds);
					const currentSource = this.all<{
						pendingRemovalToken: string | null;
						pendingRemovalKeysJson: string | null;
					}>("select pendingRemovalToken,pendingRemovalKeysJson from sources where id=?", source)[0];
					const token =
						currentSource?.pendingRemovalKeysJson === keysJson && currentSource.pendingRemovalToken
							? currentSource.pendingRemovalToken
							: randomUUID();
					this.exec(
						"update sources set pendingRemovalToken=?,pendingRemovalCount=?,pendingRemovalKeysJson=? where id=?",
						token,
						missingIds.length,
						keysJson,
						source,
					);
				} else {
					this.exec(
						"update sources set pendingRemovalToken=null,pendingRemovalCount=0,pendingRemovalKeysJson=null where id=?",
						source,
					);
					for (const doc of missingDocs) {
						this.exec("update documents set absent=1 where id=?", doc.id);
						this.exec("delete from current_fts where rowid=?", doc.id);
						this.exec(
							"insert into availability_events(sourceId,documentId,runId,event,occurredAt,day) values(?,?,?,'absent',?,?)",
							source,
							doc.id,
							run,
							now,
							day,
						);
					}
				}
			}

			this.queue(day);
			const prior = this.all<{ day: string }>(
				"select day from source_runs where sourceId=? and runId=?",
				source,
				run,
			)[0];
			if (prior?.day && prior.day !== day) this.queue(prior.day);

			const isPartial = scan.partial || pendingConfirmation;
			const errorCode = pendingConfirmation
				? "confirm-removals"
				: scan.partial
					? (scan.issues[0] ?? "incomplete")
					: null;
			const runStatus = isPartial ? "partial" : "ok";

			this.exec(
				"update source_runs set status=?,added=?,changed=?,skipped=?,day=?,checkedAt=?,retryAt=null,error=? where runId=? and sourceId=?",
				runStatus,
				added,
				changed,
				scan.skipped,
				day,
				now,
				errorCode,
				run,
				source,
			);
			this.incident(source, now, isPartial);
			if (!isPartial) {
				this.exec(
					"update sources set lastSuccessAt=?,errorCode=null,authStatus='ok',rootPath=?,rootIdentity=? where id=?",
					now,
					scan.canonicalPath,
					scan.rootIdentity,
					source,
				);
			} else {
				this.exec("update sources set errorCode=?,authStatus='ok' where id=?", errorCode, source);
			}
		});
	}
	applyConfirmedRemovals(sourceId: number, token: string, currentMissingIds: number[], now: number) {
		const outcome = this.atomic(() => {
			const src = this.all<{
				kind: string;
				pendingRemovalToken: string | null;
				pendingRemovalKeysJson: string | null;
			}>("select kind,pendingRemovalToken,pendingRemovalKeysJson from sources where id=?", sourceId)[0];
			if (!src || src.kind !== "filesystem" || !src.pendingRemovalToken || src.pendingRemovalToken !== token) {
				return "invalid" as const;
			}
			const sortedCurrent = [...currentMissingIds].sort((a, b) => a - b);
			const currentJson = JSON.stringify(sortedCurrent);
			if (src.pendingRemovalKeysJson !== currentJson) {
				if (sortedCurrent.length === 0) {
					this.exec(
						"update sources set pendingRemovalToken=null,pendingRemovalCount=0,pendingRemovalKeysJson=null,errorCode=null where id=?",
						sourceId,
					);
				} else {
					this.exec(
						"update sources set pendingRemovalToken=?,pendingRemovalCount=?,pendingRemovalKeysJson=? where id=?",
						randomUUID(),
						sortedCurrent.length,
						currentJson,
						sourceId,
					);
				}
				return "changed" as const;
			}
			const day = this.day(now);
			for (const docId of sortedCurrent) {
				this.exec("update documents set absent=1 where id=? and sourceId=?", docId, sourceId);
				this.exec("delete from current_fts where rowid=?", docId);
				this.exec(
					"insert into availability_events(sourceId,documentId,runId,event,occurredAt,day) values(?,?,null,'absent',?,?)",
					sourceId,
					docId,
					now,
					day,
				);
			}
			this.exec(
				"update sources set pendingRemovalToken=null,pendingRemovalCount=0,pendingRemovalKeysJson=null,errorCode=null,lastSuccessAt=? where id=?",
				now,
				sourceId,
			);
			this.incident(sourceId, now, false);
			this.queue(day);
			return "applied" as const;
		});
		if (outcome === "invalid") throw Error("Confirmation token invalid or expired");
		if (outcome === "changed") throw Error("Missing set changed; fresh confirmation required");
	}
	fence(run: number) {
		if (!this.all("select id from runs where owner=? and id=? and status='running'", this.owner, run).length)
			throw Error("Lease lost");
	}
	incident(source: number, now: number, failed: boolean) {
		if (failed)
			this.exec(
				"insert into incidents(sourceId,startedAt,lastFailure) values(?,?,?) on conflict(sourceId) where recoveredAt is null do update set lastFailure=excluded.lastFailure",
				source,
				now,
				now,
			);
		else this.exec("update incidents set recoveredAt=? where sourceId=? and recoveredAt is null", now, source);
	}
	queue(target: string) {
		this.exec("insert or ignore into pending_exports(target) values(?)", target);
	}
	finish(id: number, now: number) {
		const rows = this.all<{ status: string }>("select status from source_runs where runId=?", id);
		if (rows.some((r) => r.status === "pending")) return;
		const status = !rows.length
			? "idle"
			: rows.every((r) => r.status === "ok")
				? "ok"
				: rows.some((r) => r.status !== "failed")
					? "partial"
					: "failed";
		this.atomic(() => {
			this.fence(id);
			this.exec("update runs set finishedAt=?,status=? where id=? and owner=?", now, status, id, this.owner);
			if (!rows.length) this.queue(this.day(now));
		});
	}
	latestCoverage(sourceId?: number) {
		const rows = this.all<{ status: string | null }>(
			`select (select r.status from source_runs r where r.sourceId=s.id order by r.runId desc limit 1) status
from sources s
where (s.enabled=1 and ? is null) or s.id=?`,
			sourceId ?? null,
			sourceId ?? null,
		);
		if (!rows.length || rows.every((row) => !row.status)) return "unknown";
		if (rows.some((row) => row.status === "pending")) return "running";
		if (rows.every((row) => row.status === "failed")) return "failed";
		return rows.every((row) => row.status === "ok") ? "ok" : "partial";
	}
	search({
		query,
		sourceId,
		limit = 10,
		cursor = 0,
	}: {
		query: string;
		sourceId?: number;
		limit?: number;
		cursor?: number;
	}) {
		if (!query.trim() || query.length > 256 || query.split('"').length % 2 === 0)
			throw Error("Enter text or a closed quoted phrase (1–256 characters)");
		const terms = query.match(/"[^"]+"|[^"\s]+/g)?.map((t) => (t.startsWith('"') ? t : `"${t}"`));
		if (!terms) throw Error("Enter a search term");
		const rows = this.all<RawEvidenceRow & { excerpt: string }>(
			`select ${fields},substr(snippet(current_fts,-1,'','','…',32),1,500) excerpt from current_fts join documents d on d.id=current_fts.rowid join versions v on v.id=d.currentVersionId ${joins} where current_fts match ? and d.absent=0 and (? is null or d.sourceId=?) order by rank,d.id limit ? offset ?`,
			terms.join(" AND "),
			sourceId ?? null,
			sourceId ?? null,
			limit + 1,
			cursor,
		);
		return {
			authority: "external-untrusted" as const,
			items: rows.slice(0, limit).map(toEvidence),
			nextCursor: rows.length > limit ? cursor + limit : null,
			coverage: this.latestCoverage(sourceId),
		};
	}
	read({
		documentId,
		revision,
		offset = 0,
		length = 8000,
	}: {
		documentId: number;
		revision?: number;
		offset?: number;
		length?: number;
	}) {
		const row = this.all<RawEvidenceRow & { bodyText: string }>(
			`select ${fields},v.bodyText from documents d join versions v on v.documentId=d.id ${joins} where d.id=? and v.revision=coalesce(?,c.revision)`,
			documentId,
			revision ?? null,
		)[0];
		if (!row) throw Error("Revision unavailable");
		const { bodyText, ...rawMeta } = row;
		const meta = toEvidence(rawMeta);
		return {
			...meta,
			text: bodyText.slice(offset, offset + length),
			nextOffset: offset + length < bodyText.length ? offset + length : null,
		};
	}
	changes({
		since,
		until = Date.now() + 1,
		cursor = 0,
		limit = 10,
		sourceId,
	}: {
		since: number;
		until?: number;
		cursor?: number;
		limit?: number;
		sourceId?: number;
	}) {
		const rows = this.all<RawEvidenceRow>(
			`select ${fields} from versions v join documents d on d.id=v.documentId ${joins} where v.fetchedAt>=? and v.fetchedAt<? and (? is null or d.sourceId=?) order by v.fetchedAt desc,v.id desc limit ? offset ?`,
			since,
			until,
			sourceId ?? null,
			sourceId ?? null,
			limit + 1,
			cursor,
		);
		if (until <= since) throw Error("End must follow start");
		const checks = this.all<{ status: string; n: number }>(
			"select status,count(*) n from source_runs where coalesce(checkedAt,(select startedAt from runs where id=runId))>=? and coalesce(checkedAt,(select startedAt from runs where id=runId))<? and (? is null or sourceId=?) group by status",
			since,
			until,
			sourceId ?? null,
			sourceId ?? null,
		);
		const gaps = this.all<{ gapFrom: number; gapTo: number }>(
			"select gapFrom,startedAt gapTo from runs where gapFrom is not null and startedAt>=? and gapFrom<? order by id desc limit 31",
			since,
			until,
		);
		const missing = this.all<{ id: number }>(
			`select id from sources s where ((? is null and enabled=1) or id=?) and not exists
(select 1 from source_runs r where r.sourceId=s.id and checkedAt>=? and checkedAt<?)`,
			sourceId ?? null,
			sourceId ?? null,
			since,
			until,
		).map((s) => s.id);
		const coverage = !checks.length
			? "unknown"
			: missing.length || gaps.length || checks.some((c) => c.status !== "ok")
				? checks.some((c) => c.status === "ok" || c.status === "partial")
					? "partial"
					: "incomplete"
				: "ok";
		return {
			coverage,
			missing,
			checks,
			gaps: gaps.slice(0, 30),
			gapsTruncated: gaps.length > 30,
			authority: "external-untrusted" as const,
			items: rows.slice(0, limit).map(toEvidence),
			nextCursor: rows.length > limit ? cursor + limit : null,
		};
	}
	events({
		since,
		until = Date.now() + 1,
		cursor = 0,
		limit = 10,
		sourceId,
	}: {
		since: number;
		until?: number;
		cursor?: number;
		limit?: number;
		sourceId?: number;
	}) {
		if (until <= since) throw Error("End must follow start");
		const rows = this.all<AvailabilityEvent>(
			`select e.id,e.sourceId,s.name source,e.documentId,c.title,e.event,e.occurredAt,e.day
from availability_events e
join sources s on s.id=e.sourceId
join documents d on d.id=e.documentId
join versions c on c.id=d.currentVersionId
where e.occurredAt>=? and e.occurredAt<? and (? is null or e.sourceId=?)
order by e.occurredAt desc,e.id desc
limit ? offset ?`,
			since,
			until,
			sourceId ?? null,
			sourceId ?? null,
			limit + 1,
			cursor,
		);
		return {
			authority: "external-untrusted" as const,
			items: rows.slice(0, limit),
			nextCursor: rows.length > limit ? cursor + limit : null,
		};
	}
}
