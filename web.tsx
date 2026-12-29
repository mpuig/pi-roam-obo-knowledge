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
	const [name, setName] = useState(""),
		[url, setUrl] = useState("");
	const [time, setTime] = useState<string>(),
		[zone, setZone] = useState<string>();
	const [source, setSource] = useState(""),
		[query, setQuery] = useState("");
	const [results, setResults] = useState<Static<typeof Results> | Static<typeof Changes>>();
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
			</header>
			<small>
				Collection {thing} · Only the available feed window is collected. Downtime can leave permanent gaps.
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
							{v.source} · {format(v.fetchedAt)}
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
					<h3>{doc.title}</h3>
					<p>
						{doc.source} · #{doc.documentId} · r{doc.revision} of {doc.currentRevision} · {doc.contentKind}{" "}
						{doc.truncated ? "(truncated)" : ""}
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
				return (
					<article key={s.id}>
						<strong>{s.name}</strong> · {new URL(s.url).hostname} · {s.enabled ? "Active" : "Paused"}{" "}
						{edit && (
							<button
								type="button"
								onClick={() => change((ctx) => edit.toggle({ sourceId: s.id, enabled: !s.enabled }, ctx))}
							>
								{s.enabled ? "Pause" : "Resume"}
							</button>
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
							onClick={() => {
								setImportOpen((open) => !open);
								setExcluded([]);
							}}
						>
							Import JSON
						</button>
					</div>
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
