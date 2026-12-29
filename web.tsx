import { type Context, defineFacet, type Static, Translations } from "@earendil-works/pi-roam/v1";
import {
	CheckRow,
	InboxIcon,
	requestForm,
	type ThingViewProps,
	thingPage,
	useAction,
} from "@earendil-works/pi-roam/v1/web";
import { switchesPage } from "@earendil-works/pi-roam/v1/web/harness";
import { useCallback, useEffect, useState } from "react";
import {
	AddSources,
	Attention,
	type Changes,
	Collection,
	type Document,
	type Events,
	type FolderList,
	type FolderPreview,
	messages,
	type Results,
	type Snapshot,
	switches,
	Tools,
	View,
} from "./contract.ts";
import { civil, localDay } from "./lib/schedule.ts";
import styles from "./library.module.css";

type CandidateSource = { name: string; url: string };

function parseSourceList(raw: string): { items: CandidateSource[]; error?: string } {
	if (!raw.trim()) return { items: [] };
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { items: [], error: "Enter a JSON array of { name, url } objects." };
	}
	if (!Array.isArray(parsed)) return { items: [], error: "Expected a JSON array of sources." };
	const items: CandidateSource[] = [];
	const seen = new Set<string>();
	for (const entry of parsed) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return { items: [], error: "Each source must be an object with name and url." };
		}
		const { name, url } = entry as Record<string, unknown>;
		if (typeof name !== "string" || !name.trim() || typeof url !== "string" || !url.trim()) {
			return { items: [], error: "Each source needs a non-empty name and url." };
		}
		try {
			const normalized = new URL(url.trim());
			if (normalized.protocol !== "https:") return { items: [], error: "Only HTTPS feed URLs are supported." };
			if (!seen.has(normalized.href)) {
				seen.add(normalized.href);
				items.push({ name: name.trim(), url: normalized.href });
			}
		} catch {
			return { items: [], error: `Invalid URL: ${url}` };
		}
	}
	return { items };
}

const msg = messages.message;
export default defineFacet((_host, self) => {
	thingPage(self, Collection, {
		title: msg("title"),
		icon: InboxIcon,
		views: [{ id: View, title: msg("view"), area: "main", component: Library, read: [] }],
	});
	requestForm(self, Attention);
	requestForm(self, AddSources);
	switchesPage(self, Tools, {
		makeRow: CheckRow,
		title: msg("tools"),
		icon: InboxIcon,
		switches,
		note: msg("note"),
		hiddenLine: msg("hidden"),
		labels: {
			search: { label: msg("search") },
			read: { label: msg("evidence") },
			status: { label: msg("status") },
			changes: { label: msg("changes") },
			events: { label: msg("events") },
			add_sources: { label: msg("addSources") },
		},
	});
	self.contribute(Translations, messages.translations);
});
function Library({ held, thing }: ThingViewProps<typeof Collection>) {
	const access = held.can.consult;
	const edit = held.can.edit;
	const { overlap } = useAction(held);
	const [snapshot, setSnapshot] = useState<Snapshot>();
	const [error, setError] = useState("");
	const [importOpen, setImportOpen] = useState(false);
	const [importText, setImportText] = useState("");
	const [excluded, setExcluded] = useState<string[]>([]);
	const [folderOpen, setFolderOpen] = useState(false);
	const [folderList, setFolderList] = useState<Static<typeof FolderList>>();
	const [folderPreview, setFolderPreview] = useState<Static<typeof FolderPreview>>();
	const [pollInterval, setPollInterval] = useState<string>();
	const [name, setName] = useState(""),
		[url, setUrl] = useState("");
	const [time, setTime] = useState<string>(),
		[zone, setZone] = useState<string>();
	const [source, setSource] = useState(""),
		[query, setQuery] = useState("");
	const [results, setResults] = useState<Static<typeof Results> | Static<typeof Changes>>();
	const [eventList, setEventList] = useState<Static<typeof Events>>();
	const [doc, setDoc] = useState<Static<typeof Document>>();
	const [path, setPath] = useState("");
	const [active, setActive] = useState({ query: "", source: "" });
	const refresh = useCallback(async () => {
		if (!access) return;
		const r = await overlap((ctx) => access.status({}, ctx));
		if (r.kind === "done") setSnapshot(r.value);
		else setError(r.error);
	}, [access, overlap]);
	useEffect(() => {
		void refresh();
		const timer = setInterval(refresh, 3000);
		return () => clearInterval(timer);
	}, [refresh]);
	if (!access) return <p>Read access required.</p>;
	if (!snapshot) return <p>{error || "Opening collection…"}</p>;
	const { settings, last, progress, sources, exports: files } = snapshot;
	const format = (ms: number | null) =>
		ms === null ? "—" : new Date(ms).toLocaleString(undefined, { timeZone: settings.timezone });
	async function change(fn: (ctx: Context) => Promise<unknown>) {
		setError("");
		const r = await overlap(fn);
		if (r.kind === "failed") {
			setError(r.error);
			return false;
		}
		await refresh();
		return true;
	}
	async function find(q: string, s: string, cursor = 0) {
		setError("");
		setDoc(undefined);
		setEventList(undefined);
		const sourceId = Number(s) || undefined;
		const since = civil(localDay(Date.now(), settings.timezone), "00:00", settings.timezone);
		const r = await overlap<Static<typeof Results> | Static<typeof Changes>>((ctx) =>
			q ? access!.search({ query: q, sourceId, cursor }, ctx) : access!.changes({ since, sourceId, cursor }, ctx),
		);
		if (r.kind === "failed") setError(r.error);
		else {
			setActive({ query: q, source: s });
			setResults(r.value);
		}
	}
	async function loadEvents(s: string, cursor = 0) {
		setError("");
		setDoc(undefined);
		setResults(undefined);
		const sourceId = Number(s) || undefined;
		const since = civil(localDay(Date.now(), settings.timezone), "00:00", settings.timezone);
		const r = await overlap<Static<typeof Events>>((ctx) => access!.events({ since, sourceId, cursor }, ctx));
		if (r.kind === "failed") setError(r.error);
		else {
			setActive({ query: "", source: s });
			setEventList(r.value);
		}
	}
	async function show(documentId: number, revision: number, offset = 0) {
		const r = await overlap((ctx) => access!.read({ documentId, revision, offset }, ctx));
		if (r.kind === "failed") setError(r.error);
		else setDoc(r.value);
	}
	return (
		<div className={styles.library}>
			<header>
				<strong>{last?.status ?? "idle"}</strong> · Last run {format(last?.startedAt ?? null)} · Next{" "}
				{format(settings.nextDueAt)} · {settings.timezone}
				{!!settings.fsPollEnabled && (
					<>
						{" "}
						· Folder poll every {settings.fsPollIntervalMinutes}m (next {format(settings.fsPollNextDueAt)})
					</>
				)}
			</header>
			<small>
				Collection {thing} · Feeds collect only the available feed window; folders snapshot local Markdown on sync.
				Downtime can leave gaps.
			</small>
			{settings.gapFrom !== null && (
				<p>
					Unobserved from {format(settings.gapFrom)} to {format(settings.gapTo)}
				</p>
			)}
			{files.pending > 0 && (
				<p>
					Markdown pending for {files.pending} files · {files.lastError}
				</p>
			)}
			{error && <p role="alert">{error}</p>}
			<form
				onSubmit={(e) => {
					e.preventDefault();
					void find(query.trim(), source);
				}}
			>
				<button
					type="button"
					onClick={() => {
						setQuery("");
						void find("", source);
					}}
				>
					Today
				</button>
				<button
					type="button"
					onClick={() => {
						void loadEvents(source);
					}}
				>
					Events
				</button>
				<select aria-label="Source" value={source} onChange={(e) => setSource(e.target.value)}>
					<option value="">All sources</option>
					{sources.map((s) => (
						<option key={s.id} value={s.id}>
							{s.name}
						</option>
					))}
				</select>
				<input
					type="search"
					aria-label="Search terms"
					maxLength={256}
					placeholder='Words or "a phrase"'
					value={query}
					onChange={(e) => setQuery(e.target.value)}
				/>
				<button type="submit">Search</button>
			</form>
			{eventList && (
				<section>
					<b>Availability events</b>
					{!eventList.items.length && <p>No availability events recorded today.</p>}
					{eventList.items.map((ev) => (
						<article key={ev.id}>
							<button type="button" onClick={() => show(ev.documentId, 1)}>
								{ev.title || "Untitled"} (#{ev.documentId})
							</button>{" "}
							· <strong>{ev.event}</strong> · {ev.source} · {format(ev.occurredAt)}
						</article>
					))}
					{eventList.nextCursor !== null && (
						<button type="button" onClick={() => loadEvents(active.source, eventList.nextCursor!)}>
							Next events
						</button>
					)}
				</section>
			)}
			{results && (
				<section>
					<b>
						{active.query || "Today"} · Coverage {results.coverage}
					</b>
					{!results.items.length && (
						<p>{results.coverage === "ok" && !active.query ? "No new items" : "No recorded matches"}</p>
					)}
					{results.items.map((v) => (
						<article key={`${v.documentId}-${v.revision}`}>
							<button type="button" onClick={() => show(v.documentId, v.revision)}>
								{v.title || "Untitled"} · r{v.revision}
							</button>{" "}
							{v.absent && <strong>[absent]</strong>} {v.source} · {format(v.fetchedAt)}
							{v.periodo && <> · {v.periodo}</>}
							{v.tags.length > 0 && <> · [{v.tags.join(", ")}]</>}
							{"excerpt" in v && <p>{v.excerpt}</p>}
						</article>
					))}
					{results.nextCursor !== null && (
						<button type="button" onClick={() => find(active.query, active.source, results.nextCursor!)}>
							Next results
						</button>
					)}
				</section>
			)}
			{doc && (
				<section>
					<h3>
						{doc.title} {doc.absent && <small>[absent]</small>}
					</h3>
					<p>
						{doc.source} · #{doc.documentId} · r{doc.revision} of {doc.currentRevision} · {doc.contentKind}{" "}
						{doc.truncated ? "(truncated)" : ""}
						{doc.periodo && <> · Period {doc.periodo}</>}
						{doc.tags.length > 0 && <> · Tags: {doc.tags.join(", ")}</>}
					</p>
					<small>
						Published {format(doc.publishedAt)} · First seen {format(doc.firstSeenAt)} · Detected{" "}
						{format(doc.fetchedAt)} · Last seen {format(doc.lastSeenAt)}
					</small>
					<p>{doc.text}</p>
					{doc.nextOffset !== null && (
						<button type="button" onClick={() => show(doc.documentId, doc.revision, doc.nextOffset!)}>
							Continue
						</button>
					)}
					{doc.revision > 1 && (
						<button type="button" onClick={() => show(doc.documentId, doc.revision - 1)}>
							Older revision
						</button>
					)}
					{doc.revision < doc.currentRevision && (
						<button type="button" onClick={() => show(doc.documentId, doc.revision + 1)}>
							Newer revision
						</button>
					)}
					{doc.canonicalUrl && /^https?:\/\//i.test(doc.canonicalUrl) && (
						<a target="_blank" rel="noreferrer" href={doc.canonicalUrl}>
							Open original
						</a>
					)}
				</section>
			)}
			<h3>Sources · {sources.length}</h3>
			{sources.map((s) => {
				const r = progress.find((x) => x.sourceId === s.id);
				const sourceLabel =
					s.kind === "filesystem"
						? `Folder · ${s.rootId ?? "disconnected"}`
						: `Feed · ${s.url ? new URL(s.url).hostname : "—"}`;
				const canToggle = s.kind === "feed" || !s.authStatus || s.authStatus === "ok";
				return (
					<article key={s.id}>
						<strong>{s.name}</strong> · {sourceLabel} ·{" "}
						{s.authStatus && s.authStatus !== "ok" ? s.authStatus : s.enabled ? "Active" : "Paused"}{" "}
						{edit && canToggle && (
							<button
								type="button"
								onClick={() => change((ctx) => edit.toggle({ sourceId: s.id, enabled: !s.enabled }, ctx))}
							>
								{s.enabled ? "Pause" : "Resume"}
							</button>
						)}
						{edit && s.kind === "filesystem" && s.authStatus !== "disconnected" && (
							<button
								type="button"
								onClick={() => change((ctx) => edit.disconnectFolder({ sourceId: s.id }, ctx))}
							>
								Disconnect
							</button>
						)}
						{edit && s.pendingRemovalToken && s.pendingRemovalCount > 0 && (
							<div role="alert">
								{s.pendingRemovalCount} notes missing from folder. Confirm to mark them absent (history stays
								readable).{" "}
								<button
									type="button"
									onClick={() =>
										change((ctx) =>
											edit.confirmRemovals({ sourceId: s.id, token: s.pendingRemovalToken! }, ctx),
										)
									}
								>
									Confirm removals
								</button>
							</div>
						)}
						<div>
							Last success {format(s.lastSuccessAt)} {s.errorCode}
						</div>
						{r && (
							<small>
								{r.status} · attempt {r.attempt} · {r.added} new · {r.changed} updated · {r.skipped} skipped{" "}
								{r.retryAt && `· Retry ${format(r.retryAt)}`}
							</small>
						)}
					</article>
				);
			})}
			{edit && (
				<>
					<div>
						<button type="button" onClick={() => change((ctx) => edit.sync({}, ctx))}>
							Sync now
						</button>
						<button
							type="button"
							onClick={async () => {
								const next = !folderOpen;
								setFolderOpen(next);
								setFolderPreview(undefined);
								if (next) {
									const r = await overlap((ctx) => edit.listFolders({}, ctx));
									if (r.kind === "done") setFolderList(r.value);
									else setError(r.error);
								}
							}}
						>
							Add folder
						</button>
						<button
							type="button"
							onClick={() => {
								setImportOpen((open) => !open);
								setExcluded([]);
							}}
						>
							Import JSON
						</button>
					</div>
					{folderOpen && (
						<fieldset>
							<legend>Add local Markdown folder</legend>
							{!folderList && <p>Loading authorized folders…</p>}
							{folderList && folderList.status !== "ok" && (
								<p>
									No authorized folders available ({folderList.status}). Create{" "}
									<code>filesystem-roots.json</code> next to <code>collection.sqlite</code> on the server
									(locate the directory with <code>pi-roam paths</code>).
								</p>
							)}
							{folderList && folderList.status === "ok" && folderList.roots.length === 0 && (
								<p>Manifest contains no folders.</p>
							)}
							{folderList &&
								folderList.status === "ok" &&
								folderList.roots.map((root) => (
									<div key={root.id}>
										<strong>{root.name}</strong> (<code>{root.id}</code>)
										{root.exclusions.length > 0 && <> · Excludes: {root.exclusions.join(", ")}</>}{" "}
										{root.connected ? (
											<small>Connected</small>
										) : (
											<button
												type="button"
												onClick={async () => {
													setError("");
													const r = await overlap((ctx) => edit.previewFolder({ rootId: root.id }, ctx));
													if (r.kind === "done") setFolderPreview(r.value);
													else setError(r.error);
												}}
											>
												Preview
											</button>
										)}
									</div>
								))}
							{folderPreview && (
								<div>
									<p>
										<strong>{folderPreview.name}</strong>: {folderPreview.noteCount} eligible Markdown note
										{folderPreview.noteCount === 1 ? "" : "s"}
										{folderPreview.truncated ? " (partial preview — limits reached)" : ""}.
										{folderPreview.exclusions.length > 0 && (
											<> Exclusions: {folderPreview.exclusions.join(", ")}.</>
										)}
									</p>
									<p role="alert">{folderPreview.warning}</p>
									<button
										type="button"
										onClick={async () => {
											if (await change((ctx) => edit.connectFolder({ rootId: folderPreview.rootId }, ctx))) {
												setFolderOpen(false);
												setFolderPreview(undefined);
											}
										}}
									>
										Confirm folder
									</button>
								</div>
							)}
						</fieldset>
					)}
					{importOpen &&
						(() => {
							const parsed = parseSourceList(importText);
							const selected = parsed.items.filter((item) => !excluded.includes(item.url));
							return (
								<fieldset>
									<legend>Import feeds from JSON</legend>
									<textarea
										rows={4}
										aria-label="Sources JSON"
										placeholder='[{"name":"Example","url":"https://example.org/feed"}]'
										value={importText}
										onChange={(e) => {
											setImportText(e.target.value);
											setExcluded([]);
										}}
									/>
									{parsed.error && <p role="alert">{parsed.error}</p>}
									{parsed.items.map((item) => (
										<label key={item.url}>
											<input
												type="checkbox"
												checked={!excluded.includes(item.url)}
												onChange={(e) =>
													setExcluded(
														e.target.checked
															? excluded.filter((u) => u !== item.url)
															: [...excluded, item.url],
													)
												}
											/>
											{item.name} · {new URL(item.url).hostname}
										</label>
									))}
									<button
										type="button"
										disabled={!selected.length}
										onClick={async () => {
											if (await change((ctx) => edit.add({ sources: selected }, ctx))) {
												setImportOpen(false);
												setImportText("");
												setExcluded([]);
											}
										}}
									>
										Confirm import
									</button>
								</fieldset>
							);
						})()}
					<form
						onSubmit={async (e) => {
							e.preventDefault();
							if (await change((ctx) => edit.add({ sources: [{ name, url }] }, ctx))) {
								setName("");
								setUrl("");
							}
						}}
					>
						<input
							required
							aria-label="Feed name"
							placeholder="Feed name"
							maxLength={100}
							value={name}
							onChange={(e) => setName(e.target.value)}
						/>
						<input
							required
							type="url"
							aria-label="Feed URL"
							placeholder="https://…"
							maxLength={4096}
							value={url}
							onChange={(e) => setUrl(e.target.value)}
						/>
						<button type="submit">Add feed</button>
					</form>
					<h3>Daily update</h3>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							void change((ctx) =>
								edit.schedule(
									{ enabled: true, time: time ?? settings.localTime, zone: zone ?? settings.timezone },
									ctx,
								),
							);
						}}
					>
						<input
							type="time"
							aria-label="Local time"
							value={time ?? settings.localTime}
							onChange={(e) => setTime(e.target.value)}
						/>
						<input
							aria-label="Time zone"
							value={zone ?? settings.timezone}
							onChange={(e) => setZone(e.target.value)}
						/>
						<button type="submit">{settings.enabled ? "Save schedule" : "Enable daily updates"}</button>
						{!!settings.enabled && (
							<button
								type="button"
								onClick={() =>
									change((ctx) =>
										edit.schedule({ enabled: false, time: settings.localTime, zone: settings.timezone }, ctx),
									)
								}
							>
								Disable schedule
							</button>
						)}
					</form>
					<h3>Folder polling</h3>
					<form
						onSubmit={(e) => {
							e.preventDefault();
							const minutes = Number.parseInt(pollInterval ?? String(settings.fsPollIntervalMinutes), 10);
							void change((ctx) => edit.configurePolling({ enabled: true, intervalMinutes: minutes }, ctx));
						}}
					>
						<input
							type="number"
							min={1}
							max={1440}
							aria-label="Polling interval minutes"
							value={pollInterval ?? String(settings.fsPollIntervalMinutes)}
							onChange={(e) => setPollInterval(e.target.value)}
						/>
						<button type="submit">
							{settings.fsPollEnabled ? "Save folder polling" : "Enable folder polling"}
						</button>
						{!!settings.fsPollEnabled && (
							<button
								type="button"
								onClick={() =>
									change((ctx) =>
										edit.configurePolling(
											{ enabled: false, intervalMinutes: settings.fsPollIntervalMinutes },
											ctx,
										),
									)
								}
							>
								Disable folder polling
							</button>
						)}
					</form>
					<div>
						<button type="button" onClick={() => change((ctx) => edit.rebuild(ctx))}>
							Rebuild Markdown
						</button>
						<button type="button" onClick={() => change(async (ctx) => setPath(await edit.directory({}, ctx)))}>
							Show export folder
						</button>
					</div>
					{path && <code>{path}</code>}
				</>
			)}
		</div>
	);
}
