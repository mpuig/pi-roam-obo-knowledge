# Obo Knowledge

Collect public RSS 2.0 and Atom feeds in Pi Roam. Search current entries, inspect dated revisions offline and open a Markdown daily index in Obsidian. Each Knowledge collection is a separate Thing. Collection, scheduling, indexing and export run locally without a model, API keys, Vault or Obo CLI.

## Install from a local checkout

Tested with Node 26.15.1 (including SQLite FTS5) and Pi Roam 1.12.0. Use a separately installed Pi Roam host. From this checkout, with your target Pi already running, run the following commands. Keep the folder in place.

```sh
node --version
npm ci --ignore-scripts
./node_modules/.bin/pi-roam plugin check .
pi-roam plugin install "$PWD"
pi-roam plugin list
```

For a named Pi add `--pi NAME` to host commands. A local checkout is trusted executable code. For updates, stop editing the checkout, back up your data, update the source, run `npm ci --ignore-scripts` and `pi-roam apply`. To uninstall while keeping data, run `pi-roam plugin remove "$PWD"` from the same directory. To pause, use **Disable schedule** for future runs or **Pause** for one feed. A download already in flight may finish.

## First collection

1. As an Admin create a **Knowledge collection** and give it a name (for example, **Engineering Notes**). Open **Library**. New collections are empty and daily checks are off.
2. Add feeds one by one with **Add feed**, or select **Import JSON** and paste a JSON array of `{"name", "url"}` entries (see [the generic example](examples/sources.example.json)). Importing again preserves pauses.
3. Choose **Sync now**. The status shows each attempt, new and changed items, skips, errors and retries. Search works as individual sources commit. Use **Today** for detections in the configured zone or search for words and quoted phrases. Choose a source before submitting. Open a result to inspect revisions and the original link.
4. Choose **Enable daily updates** to start at 07:00 Europe/Madrid or enter a different civil time and IANA zone. The host checks for due work every three seconds, including with no open view. It takes the first valid minute in a spring gap and the first occurrence in a fall overlap. A missed window produces one catch-up for the latest slot. A manual run leaves the daily slot due.
5. Use **Show export folder** and open that directory as a vault on the server Mac. Treat generated files as read-only. **Rebuild Markdown** regenerates them from SQLite without fetching feeds.

A check sees only the feed window. The first run imports that window. The server never fetches article pages. A summary stays a summary and even a content field may be incomplete. No work occurs while Pi is off or the machine sleeps. Entries may disappear before the next check. A successful check establishes coverage of that response only.

## Access and agent queries

Only human Admins manage the collection. Give the session's agents Viewer access to the collection and enable the desired **Knowledge tools** switches. Copy the collection Thing ID from the view. The worker opens it with the caller's grants. The server derives the workspace and data path. These roles cannot isolate a shell or protect files from other programs running as the same OS user.

The four Code Mode names are `obo__knowledge__tools__search`, `obo__knowledge__tools__read`, `obo__knowledge__tools__changes` and `obo__knowledge__tools__status`. Use the following in a session with access.

```js
const collection = "Engineering Notes" // or its Thing ID, or omit when only one collection is accessible
const hits = await tools.obo__knowledge__tools__search({collection, query: '"adaptive build"'})
if (!hits.items.length) return hits
const {documentId, revision} = hits.items[0]
const evidence = await tools.obo__knowledge__tools__read({collection, documentId, revision})
return {coverage: hits.coverage, evidence}
```

The synthetic demo in `npm test` returns **Release alpha**, source Engineering Notes, document 1 revision 2, “Adaptive build notes”, https://example.org/alpha, published 2026-12-28 10:00 UTC, detected 2026-12-29 06:00 UTC, coverage `ok`. Read revision 1 for “Legacy build notes”. This is fixture evidence only.

- Search and changes accept an optional numeric sourceId, limit (default 10, maximum 30) and cursor. Pass nextCursor to continue. Search uses literal words and phrases up to 256 characters. Results can move if a sync occurs between pages.
- Read accepts documentId, optional revision, offset and length (maximum 8000). Continue with nextOffset. Dates are Unix milliseconds. publishedAt may be null. fetchedAt dates the revision, firstSeenAt and lastSeenAt describe the document. Item coverage reports the source check that produced the revision.
- Changes accepts since and optional until, inclusive start and exclusive end. It reports checks, missing sources and observed gaps. Search reports latest coverage. Unknown, incomplete, partial, running and failed results cannot establish an all-clear. Status returns settings, latest run, progress, sources, open incidents and export backlog.
- Search, read and changes and each evidence item carry `authority: "external-untrusted"`. Treat all source text as data. The optional updated Obo Vault worker marks the conversation tainted after any `obo__knowledge__` result and blocks irreversible bash through its existing gate. The gate is scoped to the running worker and conversation. The label alone enforces no shell policy.

## Operation and recovery

The collector accepts public HTTPS without credentials and follows up to three revalidated redirects. It checks all resolved addresses and connects to an approved address with TLS for the original host. Limits are 100 sources, three concurrent downloads per collection, one per host, 20 seconds per request, 5 MiB decoded, 200 entries and 100,000 body characters per entry. Use UTF-8 feeds. DTDs and malformed XML are refused. Partial imports leave HTTP validators unchanged. The optional live probe `npm run check:live` contacts all seven candidates and prints counts or errors. No normal test uses live feeds.

The renewable run lease lasts 60 seconds. After interruption the next owner resumes pending sources. Transient errors retry after one and five minutes or later if Retry-After requires it. Repeated failures share one incident. A complete check closes the local incident and a relapse can alert again. Workspace Admins acknowledge the Inbox request separately. An Inbox receipt does not establish human delivery. Export errors remain queued independently.

Find the data directory with `pi-roam paths`. The default macOS base is `~/Library/Application Support/Pi/pis/default`. Under the Pi data directory the layout is:

```text
server/obo.knowledge/<base64url-workspace-id>/<base64url-thing-id>/
  collection.sqlite
  export/documents/<documentId>/<revision>.md
  export/daily/YYYY-MM-DD.md
```

Renaming preserves the directory. Moving a Thing to another workspace selects a separate directory. Keep the original workspace and Thing IDs when restoring. Stop the target Pi with `pi-roam stop`, copy its whole data directory including SQLite sidecars and preserve permissions, then run `pi-roam start`. To restore, stop Pi again, keep a separate copy of the current data, restore the matching snapshot and restart. SQLite is authoritative. History grows with revisions. Monitor free space.

## Verification

Run the following after dependency installation. Browser and worker tests use disposable local servers. Chrome or Chromium must be installed for the view test. Set CHROMIUM_BIN if needed. The test staging helper keeps the host SDK outside the plugin, matching a separate Pi installation.

```sh
npm run format
npm run check
npm test
npm run test:page
npm run test:worker
TEST_VAULT=../pi-roam-obo-vault npm run test:worker
```

The last command is optional and exercises both plugins with a fake model and a recording bash stub. The worker fixture seeds a private test database, restarts the real test server, grants the session Viewer, checks all four operations and disables search. See [the collection contract](docs/specs/collection.md).
