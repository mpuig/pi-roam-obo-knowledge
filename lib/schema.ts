import type { DatabaseSync } from "node:sqlite";

export function migrate(db: DatabaseSync) {
	db.exec(
		"PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; CREATE VIRTUAL TABLE temp.probe USING fts5(x); DROP TABLE temp.probe; BEGIN IMMEDIATE",
	);
	try {
		let version = Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
		if (version === 0) {
			db.exec(`
CREATE TABLE settings(enabled INTEGER,timezone TEXT,localTime TEXT,nextDueAt INTEGER,gapFrom INTEGER,gapTo INTEGER);
INSERT INTO settings VALUES(0,'Europe/Madrid','07:00',NULL,NULL,NULL);
CREATE TABLE sources(id INTEGER PRIMARY KEY,name TEXT,url TEXT UNIQUE,enabled INTEGER DEFAULT 1,etag TEXT,lastModified TEXT,lastAttemptAt INTEGER,lastSuccessAt INTEGER,errorCode TEXT);
CREATE TABLE runs(id INTEGER PRIMARY KEY,trigger TEXT,slotKey TEXT UNIQUE,startedAt INTEGER,finishedAt INTEGER,status TEXT,leaseUntil INTEGER,owner TEXT,gapFrom INTEGER);
CREATE UNIQUE INDEX exclusive_run ON runs(status) WHERE status='running';
CREATE TABLE source_runs(runId INTEGER REFERENCES runs,sourceId INTEGER REFERENCES sources,attempt INTEGER DEFAULT 0,status TEXT DEFAULT 'pending',added INTEGER DEFAULT 0,changed INTEGER DEFAULT 0,skipped INTEGER DEFAULT 0,error TEXT,retryAt INTEGER,checkedAt INTEGER,day TEXT,PRIMARY KEY(runId,sourceId));
CREATE TABLE documents(id INTEGER PRIMARY KEY,sourceId INTEGER REFERENCES sources,externalKey TEXT,currentVersionId INTEGER REFERENCES versions,firstSeenAt INTEGER,lastSeenAt INTEGER,UNIQUE(sourceId,externalKey));
CREATE TABLE versions(id INTEGER PRIMARY KEY,documentId INTEGER REFERENCES documents,revision INTEGER,title TEXT,canonicalUrl TEXT,publishedAt INTEGER,fetchedAt INTEGER,bodyText TEXT,contentKind TEXT,hash TEXT,runId INTEGER REFERENCES runs,day TEXT,truncated INTEGER,UNIQUE(documentId,revision));
CREATE INDEX detections ON versions(fetchedAt,id);
CREATE INDEX daily_versions ON versions(day,id);
CREATE INDEX daily_checks ON source_runs(day,runId);
CREATE INDEX observations ON source_runs(sourceId,checkedAt);
CREATE TABLE pending_exports(target TEXT PRIMARY KEY,attempts INTEGER DEFAULT 0,lastError TEXT);
CREATE TABLE incidents(id INTEGER PRIMARY KEY,sourceId INTEGER REFERENCES sources,startedAt INTEGER,lastFailure INTEGER,recoveredAt INTEGER,notified INTEGER DEFAULT 0);
CREATE UNIQUE INDEX open_incident ON incidents(sourceId) WHERE recoveredAt IS NULL;
CREATE VIRTUAL TABLE current_fts USING fts5(title,body);
PRAGMA user_version=1;`);
			version = 1;
		}
		if (version === 1) {
			db.exec(`
ALTER TABLE settings ADD COLUMN fsPollEnabled INTEGER NOT NULL DEFAULT 0;
ALTER TABLE settings ADD COLUMN fsPollIntervalMinutes INTEGER NOT NULL DEFAULT 15;
ALTER TABLE settings ADD COLUMN fsPollNextDueAt INTEGER;
ALTER TABLE settings ADD COLUMN fsPollGapFrom INTEGER;
ALTER TABLE settings ADD COLUMN fsPollGapTo INTEGER;

ALTER TABLE sources ADD COLUMN kind TEXT NOT NULL DEFAULT 'feed';
ALTER TABLE sources ADD COLUMN rootId TEXT;
ALTER TABLE sources ADD COLUMN rootPath TEXT;
ALTER TABLE sources ADD COLUMN rootIdentity TEXT;
ALTER TABLE sources ADD COLUMN excludeJson TEXT;
ALTER TABLE sources ADD COLUMN pendingRemovalToken TEXT;
ALTER TABLE sources ADD COLUMN pendingRemovalCount INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sources ADD COLUMN pendingRemovalKeysJson TEXT;
ALTER TABLE sources ADD COLUMN authStatus TEXT;
CREATE UNIQUE INDEX sources_root_id ON sources(rootId) WHERE rootId IS NOT NULL;

ALTER TABLE documents ADD COLUMN absent INTEGER NOT NULL DEFAULT 0;
ALTER TABLE documents ADD COLUMN locator TEXT;

ALTER TABLE versions ADD COLUMN periodo TEXT;
ALTER TABLE versions ADD COLUMN tagsJson TEXT;

CREATE TABLE availability_events(
	id INTEGER PRIMARY KEY,
	sourceId INTEGER NOT NULL REFERENCES sources,
	documentId INTEGER NOT NULL REFERENCES documents,
	runId INTEGER REFERENCES runs,
	event TEXT NOT NULL CHECK(event IN ('absent','reappeared')),
	occurredAt INTEGER NOT NULL,
	day TEXT NOT NULL
);
CREATE INDEX availability_events_time ON availability_events(occurredAt,id);
CREATE INDEX availability_events_day ON availability_events(day,id);

DROP TABLE current_fts;
CREATE VIRTUAL TABLE current_fts USING fts5(title,body,tags);
INSERT INTO current_fts(rowid,title,body,tags)
SELECT d.id,v.title,v.bodyText,''
FROM documents d
JOIN versions v ON v.id=d.currentVersionId
WHERE d.absent=0;

PRAGMA user_version=2;`);
			version = 2;
		}
		if (version !== 2) throw Error("Unsupported database version");
		db.exec("COMMIT");
	} catch (error) {
		try {
			db.exec("ROLLBACK");
		} catch {
			/* ignore rollback failure */
		}
		throw error;
	}
}
