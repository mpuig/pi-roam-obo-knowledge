import type { DatabaseSync } from "node:sqlite";
export function migrate(db: DatabaseSync) {
	db.exec(
		"PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; CREATE VIRTUAL TABLE temp.probe USING fts5(x); DROP TABLE temp.probe; BEGIN IMMEDIATE",
	);
	const version = db.prepare("PRAGMA user_version").get()?.user_version;
	if (version === 0)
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
	else if (version !== 1) throw Error("Unsupported database version");
	db.exec("COMMIT");
}
