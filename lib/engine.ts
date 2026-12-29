import { flush } from "./export.ts";
import { parse } from "./feed.ts";
import { download, FeedError, limits, type Transport } from "./network.ts";
import { slots } from "./schedule.ts";
import type { Run, Source, Store } from "./store.ts";

type Progress = {
	sourceId: number;
	attempt: number;
	status: string;
	added: number;
	changed: number;
	skipped: number;
	error: string | null;
	retryAt: number | null;
};
export function configure(db: Store, enabled: boolean, time: string, zone: string, now: number) {
	const { next } = slots(now, time, zone);
	db.exec(
		"update settings set enabled=?,timezone=?,localTime=?,nextDueAt=?",
		+enabled,
		zone,
		time,
		enabled ? next : null,
	);
}
export class Engine {
	db: Store;
	transport: Transport;
	now: () => number;
	busy = false;
	constructor(db: Store, transport: Transport = download, now = Date.now) {
		this.db = db;
		this.transport = transport;
		this.now = now;
	}
	status() {
		const db = this.db;
		const last =
			db.all<Omit<Run, "owner" | "leaseUntil"> & { trigger: string }>(
				"select id,trigger,status,slotKey,startedAt,finishedAt from runs order by id desc limit 1",
			)[0] ?? null;
		const progress = db.all<Progress>(
			"select sourceId,attempt,status,added,changed,skipped,error,retryAt from source_runs where runId=? order by sourceId",
			last?.id ?? 0,
		);
		return {
			last,
			settings: db.settings,
			progress,
			sources: db.sources.map(({ etag, lastModified, ...s }) => s),
			incidents: db.all<{
				id: number;
				sourceId: number;
				startedAt: number;
				lastFailure: number;
				recoveredAt: number | null;
				notified: number;
			}>("select * from incidents where recoveredAt is null"),
			exports: db.all<{ pending: number; lastError: string | null }>(
				"select count(*) pending,max(lastError) lastError from pending_exports",
			)[0],
		};
	}
	async tick(signal = new AbortController().signal) {
		if (this.busy || signal.aborted) return;
		this.busy = true;
		const db = this.db;
		try {
			const now = this.now();
			const settings = db.settings;
			if (settings.enabled && settings.nextDueAt !== null && settings.nextDueAt <= now) {
				const { latest, next } = slots(now, settings.localTime, settings.timezone);
				db.start("daily", now, String(latest), next);
			}
			const run = db.all<Run>("select * from runs where status='running'")[0];
			if (!run) {
				flush(db);
				return;
			}
			const renew = () =>
				db.exec(
					"update runs set owner=?,leaseUntil=? where id=? and status='running' and (owner=? or leaseUntil<=?)",
					db.owner,
					this.now() + 60000,
					run.id,
					db.owner,
					this.now(),
				).changes;
			if (!renew()) return;
			const timer = setInterval(() => {
				try {
					renew();
				} catch {
					/* A lost lease is fenced at commit. */
				}
			}, 15000);
			try {
				const pending = db.all<Source & { attempt: number }>(
					"select s.*,r.attempt from sources s join source_runs r on s.id=r.sourceId where r.runId=? and r.status='pending' and coalesce(retryAt,0)<=? order by s.id",
					run.id,
					now,
				);
				const worker = async () => {
					while (!signal.aborted) {
						const source = pending.shift();
						if (!source) return;
						await this.check(run.id, source, signal);
					}
				};
				const results = await Promise.allSettled(Array.from({ length: limits.parallel }, worker));
				for (const r of results) if (r.status === "rejected") throw r.reason;
				if (!signal.aborted) {
					db.finish(run.id, this.now());
					flush(db);
				}
			} finally {
				clearInterval(timer);
			}
		} finally {
			this.busy = false;
		}
	}
	async check(run: number, s: Source & { attempt: number }, signal: AbortSignal) {
		const db = this.db;
		const headers: Record<string, string> = {};
		if (s.etag) headers["If-None-Match"] = s.etag;
		if (s.lastModified) headers["If-Modified-Since"] = s.lastModified;
		const start = this.now();
		const enabled = db.atomic(() => {
			db.fence(run);
			db.exec("update source_runs set attempt=attempt+1,retryAt=null where runId=? and sourceId=?", run, s.id);
			return db.exec("update sources set lastAttemptAt=? where id=? and enabled=1", start, s.id).changes;
		});
		let retryAfter = 0;
		let feed: ReturnType<typeof parse>;
		let validators: { etag?: string; lastModified?: string };
		try {
			if (!enabled) throw new FeedError("paused");
			const reply = await this.transport(s.url, headers, signal);
			if (signal.aborted) return;
			if (reply.status === 304 && s.lastSuccessAt !== null && (s.etag || s.lastModified)) {
				feed = { entries: [], partial: false, skipped: 0 };
				validators = {
					etag: reply.etag ?? s.etag ?? undefined,
					lastModified: reply.lastModified ?? s.lastModified ?? undefined,
				};
			} else {
				if (reply.status !== 200) {
					const value = reply.retryAfter ?? "";
					retryAfter = (/^\d+$/.test(value) ? this.now() + Number(value) * 1000 : Date.parse(value)) || 0;
					throw new FeedError(
						`HTTP ${reply.status}`,
						[408, 425, 429].includes(reply.status) || reply.status >= 500,
					);
				}
				feed = parse(reply.body ?? "", reply.base ?? s.url);
				validators = reply;
			}
		} catch (error) {
			if (signal.aborted) return;
			const now = this.now();
			const failure =
				error instanceof FeedError
					? error
					: new FeedError(
							error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
								? "timeout"
								: "transport",
							true,
						);
			const retry =
				failure.retry && s.attempt < 2
					? Math.max(now + (s.attempt ? 300000 : 60000), Math.min(8640000000000000, retryAfter))
					: null;
			db.atomic(() => {
				db.fence(run);
				const day = db.day(now);
				const prior = db.all<{ day: string }>(
					"select day from source_runs where sourceId=? and runId=?",
					s.id,
					run,
				)[0];
				if (prior?.day && prior.day !== day) db.queue(prior.day);
				db.exec(
					"update source_runs set status=?,error=?,retryAt=?,checkedAt=?,day=? where runId=? and sourceId=?",
					retry ? "pending" : "failed",
					failure.message,
					retry,
					now,
					day,
					run,
					s.id,
				);
				db.exec("update sources set errorCode=? where id=?", failure.message, s.id);
				if (!retry && enabled) db.incident(s.id, now, true);
				db.queue(day);
			});
			return;
		}
		db.save(run, s.id, feed, this.now(), validators);
	}
}
