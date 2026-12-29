import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Engine } from "../lib/engine.ts";
import { Store } from "../lib/store.ts";

test("migrates a populated v1 database to v2 preserving RSS hashes, FTS, pauses, incidents and schedule", async (t) => {
	const base = realpathSync(mkdtempSync(join(tmpdir(), "migrate-v1-")));
	const dataDir = join(base, "collection");
	const notesDir = join(base, "notes");
	mkdirSync(dataDir, { recursive: true });
	mkdirSync(notesDir, { recursive: true });
	t.after(() => rmSync(base, { recursive: true, force: true }));

	// Build a genuine v1 database using the exact v1 schema.
	const rawDb = new DatabaseSync(join(dataDir, "collection.sqlite"));
	const scheduledDue = Date.parse("2026-12-30T06:00Z");
	const title = "Release alpha";
	const body = "Legacy build notes";
	const canonicalUrl = "https://example.org/alpha";
	const publishedAt = Date.parse("2026-12-28T10:00Z");
	const v1Hash = createHash("sha256")
		.update(JSON.stringify([title, body, "summary", canonicalUrl, publishedAt]))
		.digest("hex");

	rawDb.exec(`
		PRAGMA foreign_keys=ON;
		CREATE TABLE settings(enabled INTEGER,timezone TEXT,localTime TEXT,nextDueAt INTEGER,gapFrom INTEGER,gapTo INTEGER);
		INSERT INTO settings VALUES(1,'Europe/Madrid','07:00',${scheduledDue},NULL,NULL);
		CREATE TABLE sources(id INTEGER PRIMARY KEY,name TEXT,url TEXT UNIQUE,enabled INTEGER DEFAULT 1,etag TEXT,lastModified TEXT,lastAttemptAt INTEGER,lastSuccessAt INTEGER,errorCode TEXT);
		INSERT INTO sources(id,name,url,enabled,etag,lastSuccessAt) VALUES(1,'Active Feed','https://example.org/feed',1,'"v1-etag"',1700000000000);
		INSERT INTO sources(id,name,url,enabled,errorCode) VALUES(2,'Paused Feed','https://example.net/paused',0,'HTTP 503');
		CREATE TABLE runs(id INTEGER PRIMARY KEY,trigger TEXT,slotKey TEXT UNIQUE,startedAt INTEGER,finishedAt INTEGER,status TEXT,leaseUntil INTEGER,owner TEXT,gapFrom INTEGER);
		CREATE UNIQUE INDEX exclusive_run ON runs(status) WHERE status='running';
		INSERT INTO runs(id,trigger,startedAt,finishedAt,status,leaseUntil,owner) VALUES(1,'manual',1700000000000,1700000001000,'ok',1700000060000,'old-owner');
		CREATE TABLE source_runs(runId INTEGER REFERENCES runs,sourceId INTEGER REFERENCES sources,attempt INTEGER DEFAULT 0,status TEXT DEFAULT 'pending',added INTEGER DEFAULT 0,changed INTEGER DEFAULT 0,skipped INTEGER DEFAULT 0,error TEXT,retryAt INTEGER,checkedAt INTEGER,day TEXT,PRIMARY KEY(runId,sourceId));
		INSERT INTO source_runs(runId,sourceId,attempt,status,added,changed,skipped,checkedAt,day) VALUES(1,1,1,'ok',1,0,0,1700000001000,'2026-12-29');
		CREATE TABLE documents(id INTEGER PRIMARY KEY,sourceId INTEGER REFERENCES sources,externalKey TEXT,currentVersionId INTEGER REFERENCES versions,firstSeenAt INTEGER,lastSeenAt INTEGER,UNIQUE(sourceId,externalKey));
		CREATE TABLE versions(id INTEGER PRIMARY KEY,documentId INTEGER REFERENCES documents,revision INTEGER,title TEXT,canonicalUrl TEXT,publishedAt INTEGER,fetchedAt INTEGER,bodyText TEXT,contentKind TEXT,hash TEXT,runId INTEGER REFERENCES runs,day TEXT,truncated INTEGER,UNIQUE(documentId,revision));
		INSERT INTO documents(id,sourceId,externalKey,currentVersionId,firstSeenAt,lastSeenAt) VALUES(1,1,'alpha-guid',NULL,1700000000000,1700000000000);
		INSERT INTO versions(id,documentId,revision,title,canonicalUrl,publishedAt,fetchedAt,bodyText,contentKind,hash,runId,day,truncated)
			VALUES(1,1,1,'${title}','${canonicalUrl}',${publishedAt},1700000000000,'${body}','summary','${v1Hash}',1,'2026-12-29',0);
		UPDATE documents SET currentVersionId=1 WHERE id=1;
		CREATE INDEX detections ON versions(fetchedAt,id);
		CREATE INDEX daily_versions ON versions(day,id);
		CREATE INDEX daily_checks ON source_runs(day,runId);
		CREATE INDEX observations ON source_runs(sourceId,checkedAt);
		CREATE TABLE pending_exports(target TEXT PRIMARY KEY,attempts INTEGER DEFAULT 0,lastError TEXT);
		CREATE TABLE incidents(id INTEGER PRIMARY KEY,sourceId INTEGER REFERENCES sources,startedAt INTEGER,lastFailure INTEGER,recoveredAt INTEGER,notified INTEGER DEFAULT 0);
		CREATE UNIQUE INDEX open_incident ON incidents(sourceId) WHERE recoveredAt IS NULL;
		INSERT INTO incidents(id,sourceId,startedAt,lastFailure,recoveredAt,notified) VALUES(1,2,1700000000000,1700000000000,NULL,1);
		CREATE VIRTUAL TABLE current_fts USING fts5(title,body);
		INSERT INTO current_fts(rowid,title,body) VALUES(1,'${title}','${body}');
		PRAGMA user_version=1;
	`);
	rawDb.close();

	// Reopen with v2 Store -> triggers transactional migration!
	const db = new Store(dataDir);
	t.after(() => db.close());

	assert.equal(db.db.prepare("PRAGMA user_version").get()?.user_version, 2);
	assert.equal(db.settings.enabled, 1);
	assert.equal(db.settings.nextDueAt, scheduledDue);
	assert.equal(db.settings.fsPollEnabled, 0);
	assert.equal(db.settings.fsPollIntervalMinutes, 15);
	assert.equal(db.sources.length, 2);
	assert.equal(db.sources[0].kind, "feed");
	assert.equal(db.sources[1].enabled, 0);
	assert.equal(db.all("select * from incidents where recoveredAt is null").length, 1);

	// Historical RSS hash is untouched and existing RSS entry stays searchable in rebuilt FTS!
	const vRow = db.all<{ hash: string }>("select hash from versions where id=1")[0];
	assert.equal(vRow.hash, v1Hash);
	const searchHit = db.search({ query: "Legacy" });
	assert.equal(searchHit.items.length, 1);
	assert.equal(searchHit.items[0].documentId, 1);
	assert.deepEqual(searchHit.items[0].tags, []);
	assert.equal(searchHit.items[0].absent, false);

	// Mixed collection: connect a folder, break the folder temporarily, sync -> valid RSS feed still succeeds!
	writeFileSync(join(notesDir, "note.md"), "# Local Note\n\nContent.");
	writeFileSync(
		join(dataDir, "filesystem-roots.json"),
		JSON.stringify({ version: 1, roots: [{ id: "local", name: "Local", path: notesDir }] }),
	);
	const feedXml = readFileSync(new URL("feed.xml", import.meta.url), "utf8");
	const now = Date.UTC(2026, 11, 29, 13, 0);
	const engine = new Engine(
		db,
		async () => ({ status: 200, body: feedXml }),
		() => now,
	);
	await engine.connectFolder("local");
	rmSync(notesDir, { recursive: true, force: true }); // Folder missing!

	db.start("manual", now);
	await engine.tick();
	const st = engine.status();
	assert.equal(st.last?.status, "partial");
	const feedProgress = st.progress.find((p) => p.sourceId === 1)!;
	const folderProgress = st.progress.find((p) => p.sourceId === 3)!;
	assert.equal(feedProgress.status, "ok");
	assert.equal(folderProgress.status, "failed");
	assert.equal(folderProgress.error, "root-missing");
	// Existing RSS entry hash didn't create a duplicate revision on identical re-ingest!
	assert.equal(db.all("select * from versions where documentId=1").length, 1);
});
