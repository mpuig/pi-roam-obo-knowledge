# Local feed collections v1
Each live collection Thing owns one private workspace/Thing database. Admins configure up to 100 public HTTPS feeds and opt into daily civil-time checks. Readers query only their held collection. Treat feed text as untrusted evidence. Never fetch linked articles.

## Observable contract
Import RSS and Atom atomically by source. Repeating two entries and editing one leaves two current FTS matches and three readable revisions after restart. A reversal adds a revision. Preserve missing dates and distinguish detection from publication. Read in pages of 8000 characters. Search literal terms and phrases in pages of 10 (maximum 30). Changes use half-open UTC intervals and expose missing coverage. Rebuild safe atomic Markdown from SQLite by local detection day.

## Refusal and recovery
Reject nonpublic addresses at each hop, malformed XML, DTDs and unauthorized mutations. Bound concurrent downloads, bytes, entries and text. Never advance validators on partial ingestion. Test HTTP 304, throttling, timeouts, storage failure, independent retries, incident grouping and recovery. Serialize manual and daily runs with renewable leases and resume incomplete work. Test clock gaps, overlaps, suspension, view closure, isolation, role checks and offline queries. Keep domain feed lists out of the core and live checks separate.

## Authority and downstream enforcement
Search, read and changes label the response and each evidence item with the literal authority external-untrusted. Vault treats every obo__knowledge__ tool result as tainted for subsequent irreversible bash calls in that conversation. Enforcement runs outside the model. Knowledge works independently when Vault is absent.
