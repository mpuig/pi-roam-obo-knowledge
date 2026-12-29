import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Evidence, Store } from "./store.ts";

function safe(text: string) {
	return text.replace(/[^\p{L}\p{M}\p{N} ]/gu, (c) => `&#${c.codePointAt(0)};`);
}
function render(db: Store, target: string) {
	if (/^\d+$/.test(target)) {
		const v = db.all<Evidence & { bodyText: string }>(
			"select v.*,s.name source from versions v join documents d on d.id=v.documentId join sources s on s.id=d.sourceId where v.id=?",
			target,
		)[0];
		const link = v.canonicalUrl ? `[Original](<${v.canonicalUrl.replace(/[<>\\[\]]/g, encodeURIComponent)}>)` : "";
		return {
			file: `documents/${v.documentId}/${v.revision}.md`,
			body: `# ${safe(v.title)}

${safe(v.source)} · ${v.contentKind} · external-untrusted · revision ${v.revision} ${v.truncated ? "(truncated)" : ""} ${link}

Published ${v.publishedAt === null ? "unknown" : new Date(v.publishedAt).toISOString()} · Detected ${new Date(v.fetchedAt).toISOString()}

${safe(v.bodyText)}
`,
		};
	}
	if (!/^\d{4}-\d\d-\d\d$/.test(target)) throw Error();
	const lines = [`# ${target}`, "", "## Coverage", ""];
	if (!db.all("select 1 from source_runs where day=? limit 1", target).length)
		lines.push("No completed checks recorded.");
	for (const gap of db.all<{ gapFrom: number; startedAt: number }>(
		"select distinct gapFrom,startedAt from runs join source_runs on runs.id=runId where day=? and gapFrom is not null",
		target,
	))
		lines.push(
			`- Unobserved from ${new Date(gap.gapFrom).toISOString()} to ${new Date(gap.startedAt).toISOString()}`,
		);
	for (const r of db.all(
		"select s.name,r.* from source_runs r join sources s on r.sourceId=s.id where day=? order by runId,sourceId",
		target,
	))
		lines.push(`- Run ${r.runId} · ${safe(String(r.name))} · ${r.status} · ${r.skipped} skipped`);
	lines.push("", "## Detected", "");
	for (const v of db.all<Evidence>("select title,revision,documentId from versions where day=? order by id", target))
		lines.push(
			`- ${v.revision === 1 ? "New" : "Updated"} [${safe(v.title) || "Untitled"} · r${v.revision}](../documents/${v.documentId}/${v.revision}.md)`,
		);
	return { file: `daily/${target}.md`, body: lines.join("\n") };
}
export function flush(db: Store, limit = 250) {
	for (const { target } of db.all<{ target: string }>(
		"select target from pending_exports order by attempts,rowid limit ?",
		limit,
	)) {
		try {
			const { file, body } = render(db, target);
			const path = join(db.root, "export", file);
			mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
			const tmp = `${path}.${randomUUID()}.tmp`;
			try {
				writeFileSync(tmp, body, { mode: 0o600 });
				renameSync(tmp, path);
			} finally {
				rmSync(tmp, { force: true });
			}
			db.exec("delete from pending_exports where target=?", target);
		} catch {
			db.exec("update pending_exports set attempts=attempts+1,lastError='write failed' where target=?", target);
		}
	}
}
export function rebuild(db: Store) {
	db.exec("insert or ignore into pending_exports select cast(id as text),0,null from versions");
	db.exec("insert or ignore into pending_exports(target) select distinct day from source_runs where day is not null");
	flush(db, -1);
}
