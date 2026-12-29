import { createHash } from "node:crypto";
import { constants, lstatSync, readFileSync, realpathSync } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, isAbsolute, join, parse as parsePath, resolve, sep } from "node:path";

export const fsLimits = {
	maxDepth: 16,
	maxVisitedEntries: 10_000,
	maxNotes: 1_000,
	maxFileBytes: 1 * 1024 * 1024,
	maxBodyChars: 100_000,
	maxTotalBytes: 32 * 1024 * 1024,
	maxConcurrentReads: 4,
	maxFrontMatterBytes: 16 * 1024,
	maxManifestBytes: 256 * 1024,
	maxTitleChars: 512,
	maxPeriodoChars: 64,
	maxTags: 32,
	maxTagChars: 64,
} as const;

export const ROOT_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const NOTE_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;
const SKIPPED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "target", "__pycache__"]);

export type AuthIssue = "revoked" | "path-changed" | "root-replaced" | "manifest-missing" | "manifest-invalid";

export class FilesystemError extends Error {
	code: string;
	retry: boolean;
	authIssue?: AuthIssue;
	constructor(code: string, retry = false, authIssue?: AuthIssue) {
		super(code);
		this.code = code;
		this.retry = retry;
		this.authIssue = authIssue;
	}
}

export type ManifestRoot = {
	id: string;
	name: string;
	path: string;
	canonicalPath: string;
	exclude: string[];
};

export type ManifestResult =
	| { status: "missing"; roots: [] }
	| { status: "invalid"; roots: []; error: string }
	| { status: "ok"; roots: ManifestRoot[] };

export type FsOptions = {
	forbiddenDirs?: string[];
	homeDir?: string;
	maxDepth?: number;
	maxVisitedEntries?: number;
	maxNotes?: number;
	maxFileBytes?: number;
	maxBodyChars?: number;
	maxTotalBytes?: number;
	maxConcurrentReads?: number;
	/** Optional test hook invoked after opening a file and before re-stating it. */
	beforeRestat?: (relPath: string, attempt: number) => Promise<void> | void;
};

export type ParsedNote = {
	id: string | null;
	title: string;
	periodo: string | null;
	tags: string[];
	body: string;
};

export type ScannedNote = {
	externalKey: string;
	locator: string;
	title: string;
	periodo: string | null;
	tags: string[];
	body: string;
	hash: string;
};

export type ScanResult = {
	rootIdentity: string;
	canonicalPath: string;
	notes: ScannedNote[];
	partial: boolean;
	skipped: number;
	issues: string[];
};

export type FolderPreview = {
	rootId: string;
	name: string;
	noteCount: number;
	exclusions: string[];
	truncated: boolean;
	warning: string;
};

export const FOLDER_PRIVACY_WARNING =
	"Readers of this collection will be able to search and read the content and revision history of these notes. Separate private notes beforehand.";

function canonicalize(p: string): string {
	try {
		return realpathSync(p);
	} catch {
		return resolve(p);
	}
}

function segmentsOf(p: string): string[] {
	const normalized = resolve(p);
	const { root } = parsePath(normalized);
	const rest = normalized.slice(root.length);
	return rest ? rest.split(sep).filter(Boolean) : [];
}

function isSameOrInside(a: string, b: string): boolean {
	const segA = segmentsOf(a);
	const segB = segmentsOf(b);
	if (segA.length < segB.length) return false;
	for (let i = 0; i < segB.length; i++) {
		if (segA[i] !== segB[i]) return false;
	}
	return true;
}

function overlaps(a: string, b: string): boolean {
	return isSameOrInside(a, b) || isSameOrInside(b, a);
}

export function validateExcludeEntry(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const value = raw.trim();
	if (!value || value.startsWith("/") || value.endsWith("/") || value.includes("\\")) return null;
	if (/[*?[\]{}]/.test(value)) return null;
	const parts = value.split("/");
	for (const part of parts) {
		if (!part || part === "." || part === "..") return null;
	}
	return parts.join("/").normalize("NFC");
}

function isDirectSymlink(p: string): boolean {
	try {
		return lstatSync(p).isSymbolicLink();
	} catch {
		return false;
	}
}

/**
 * Checks whether any path segment below the macOS /var or /tmp system aliases is a symlink.
 * Always rejects if the target path itself is a symlink.
 */
function hasUnsafeSymlink(rawPath: string): boolean {
	const resolved = resolve(rawPath);
	if (isDirectSymlink(resolved)) return true;
	const { root } = parsePath(resolved);
	const parts = segmentsOf(resolved);
	let current = root;
	for (let i = 0; i < parts.length; i++) {
		current = join(current, parts[i]);
		if (i === 0 && (current === "/var" || current === "/tmp" || current === "/etc")) continue;
		if (isDirectSymlink(current)) return true;
	}
	return false;
}

function isRawPathClean(raw: string): boolean {
	if (!raw || !isAbsolute(raw)) return false;
	const parts = raw.split(/[/\\]/);
	return !parts.includes("..");
}

export function loadManifest(collectionRoot: string, options: FsOptions = {}): ManifestResult {
	const manifestPath = join(collectionRoot, "filesystem-roots.json");
	let st: ReturnType<typeof lstatSync>;
	try {
		st = lstatSync(manifestPath);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ENOENT") return { status: "missing", roots: [] };
		return { status: "invalid", roots: [], error: "manifest-invalid" };
	}
	if (st.isSymbolicLink() || !st.isFile() || st.size > fsLimits.maxManifestBytes) {
		return { status: "invalid", roots: [], error: "manifest-invalid" };
	}
	let rawText: string;
	try {
		const buf = readFileSync(manifestPath);
		if (buf.byteLength > fsLimits.maxManifestBytes) {
			return { status: "invalid", roots: [], error: "manifest-invalid" };
		}
		rawText = new TextDecoder("utf-8", { fatal: true }).decode(buf);
	} catch {
		return { status: "invalid", roots: [], error: "manifest-invalid" };
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(rawText);
	} catch {
		return { status: "invalid", roots: [], error: "manifest-invalid" };
	}
	if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
		return { status: "invalid", roots: [], error: "manifest-invalid" };
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.version !== 1 || !Array.isArray(obj.roots)) {
		return { status: "invalid", roots: [], error: "manifest-invalid" };
	}

	const homeCanonical = canonicalize(options.homeDir ?? homedir());
	const forbidden = [
		canonicalize(collectionRoot),
		canonicalize(join(collectionRoot, "export")),
		...(options.forbiddenDirs ?? []).map(canonicalize),
	];

	const seenIds = new Set<string>();
	const roots: ManifestRoot[] = [];
	for (const entry of obj.roots) {
		if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
			return { status: "invalid", roots: [], error: "manifest-invalid" };
		}
		const rec = entry as Record<string, unknown>;
		if (typeof rec.id !== "string" || !ROOT_ID_PATTERN.test(rec.id)) {
			return { status: "invalid", roots: [], error: "manifest-invalid" };
		}
		if (seenIds.has(rec.id)) {
			return { status: "invalid", roots: [], error: "manifest-invalid" };
		}
		seenIds.add(rec.id);

		if (typeof rec.name !== "string" || !rec.name.trim() || rec.name.trim().length > 100) {
			return { status: "invalid", roots: [], error: "manifest-invalid" };
		}
		if (typeof rec.path !== "string" || !isRawPathClean(rec.path)) {
			return { status: "invalid", roots: [], error: "manifest-invalid" };
		}
		if (hasUnsafeSymlink(rec.path)) {
			return { status: "invalid", roots: [], error: "symlink-blocked" };
		}
		const canonicalPath = canonicalize(rec.path);
		const sysRoot = parsePath(canonicalPath).root;
		if (canonicalPath === sysRoot || canonicalPath === homeCanonical) {
			return { status: "invalid", roots: [], error: "manifest-invalid" };
		}
		for (const dir of forbidden) {
			if (overlaps(canonicalPath, dir)) {
				return { status: "invalid", roots: [], error: "manifest-invalid" };
			}
		}

		const exclude: string[] = [];
		if (rec.exclude !== undefined) {
			if (!Array.isArray(rec.exclude)) {
				return { status: "invalid", roots: [], error: "manifest-invalid" };
			}
			for (const item of rec.exclude) {
				const clean = validateExcludeEntry(item);
				if (!clean) return { status: "invalid", roots: [], error: "manifest-invalid" };
				if (!exclude.includes(clean)) exclude.push(clean);
			}
		}

		roots.push({
			id: rec.id,
			name: rec.name.trim(),
			path: resolve(rec.path),
			canonicalPath,
			exclude,
		});
	}

	// Reject nested or duplicate roots within the same manifest.
	for (let i = 0; i < roots.length; i++) {
		for (let j = i + 1; j < roots.length; j++) {
			if (overlaps(roots[i].canonicalPath, roots[j].canonicalPath)) {
				return { status: "invalid", roots: [], error: "manifest-invalid" };
			}
		}
	}

	return { status: "ok", roots };
}

export async function verifyRootAuthorization(
	collectionRoot: string,
	rootId: string,
	boundPath: string | null,
	boundIdentity: string | null,
	options: FsOptions = {},
): Promise<{ root: ManifestRoot; identity: string }> {
	const manifest = loadManifest(collectionRoot, options);
	if (manifest.status === "missing") {
		throw new FilesystemError("auth-revoked", false, "revoked");
	}
	if (manifest.status === "invalid") {
		throw new FilesystemError(manifest.error, false, "manifest-invalid");
	}
	const root = manifest.roots.find((r) => r.id === rootId);
	if (!root) {
		throw new FilesystemError("auth-revoked", false, "revoked");
	}
	if (boundPath !== null && root.canonicalPath !== boundPath) {
		throw new FilesystemError("auth-path-changed", false, "path-changed");
	}
	if (hasUnsafeSymlink(root.path)) {
		throw new FilesystemError("symlink-blocked", false, "revoked");
	}
	let st: Awaited<ReturnType<typeof lstat>>;
	try {
		st = await lstat(root.path);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "EACCES" || code === "EPERM") throw new FilesystemError("permission-denied");
		throw new FilesystemError("root-missing");
	}
	if (st.isSymbolicLink()) {
		throw new FilesystemError("symlink-blocked", false, "revoked");
	}
	if (!st.isDirectory()) {
		throw new FilesystemError("root-missing");
	}
	const identity = `${st.dev}:${st.ino}`;
	if (boundIdentity !== null && identity !== boundIdentity) {
		throw new FilesystemError("auth-root-replaced", false, "root-replaced");
	}
	return { root, identity };
}

// --- Strict, zero-dependency safe YAML front-matter parser ---

function parseYamlScalar(raw: string): string {
	const trimmed = raw.trim();
	if (!trimmed) return "";
	if (trimmed.startsWith("&") || trimmed.startsWith("*") || trimmed.startsWith("!")) {
		throw new FilesystemError("invalid-note");
	}
	if (trimmed.startsWith('"')) {
		let out = "";
		let i = 1;
		let closed = false;
		while (i < trimmed.length) {
			const ch = trimmed[i];
			if (ch === "\\") {
				i++;
				if (i >= trimmed.length) throw new FilesystemError("invalid-note");
				const esc = trimmed[i];
				if (esc === '"') out += '"';
				else if (esc === "\\") out += "\\";
				else if (esc === "n") out += "\n";
				else if (esc === "r") out += "\r";
				else if (esc === "t") out += "\t";
				else if (esc === "/") out += "/";
				else if (esc === "u") {
					const hex = trimmed.slice(i + 1, i + 5);
					if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new FilesystemError("invalid-note");
					out += String.fromCharCode(Number.parseInt(hex, 16));
					i += 4;
				} else {
					throw new FilesystemError("invalid-note");
				}
				i++;
				continue;
			}
			if (ch === '"') {
				closed = true;
				i++;
				break;
			}
			out += ch;
			i++;
		}
		if (!closed) throw new FilesystemError("invalid-note");
		const rest = trimmed.slice(i).trim();
		if (rest && !rest.startsWith("#")) throw new FilesystemError("invalid-note");
		return out;
	}
	if (trimmed.startsWith("'")) {
		let out = "";
		let i = 1;
		let closed = false;
		while (i < trimmed.length) {
			const ch = trimmed[i];
			if (ch === "'") {
				if (trimmed[i + 1] === "'") {
					out += "'";
					i += 2;
					continue;
				}
				closed = true;
				i++;
				break;
			}
			out += ch;
			i++;
		}
		if (!closed) throw new FilesystemError("invalid-note");
		const rest = trimmed.slice(i).trim();
		if (rest && !rest.startsWith("#")) throw new FilesystemError("invalid-note");
		return out;
	}
	// Strip inline comment preceded by whitespace.
	const commentIdx = trimmed.search(/[ \t]+#/);
	const clean = (commentIdx >= 0 ? trimmed.slice(0, commentIdx) : trimmed).trim();
	if (
		clean.startsWith("&") ||
		clean.startsWith("*") ||
		clean.startsWith("!") ||
		clean.startsWith("{") ||
		clean.startsWith("|") ||
		clean.startsWith(">")
	) {
		throw new FilesystemError("invalid-note");
	}
	return clean;
}

function parseInlineArray(raw: string): string[] {
	const trimmed = raw.trim();
	if (!trimmed.startsWith("[")) throw new FilesystemError("invalid-note");
	// Find matching closing bracket outside quotes.
	let inQuote: '"' | "'" | null = null;
	let closeIdx = -1;
	for (let i = 1; i < trimmed.length; i++) {
		const ch = trimmed[i];
		if (inQuote === '"') {
			if (ch === "\\") {
				i++;
				continue;
			}
			if (ch === '"') inQuote = null;
		} else if (inQuote === "'") {
			if (ch === "'" && trimmed[i + 1] === "'") {
				i++;
				continue;
			}
			if (ch === "'") inQuote = null;
		} else {
			if (ch === '"' || ch === "'") inQuote = ch;
			else if (ch === "[" || ch === "{") throw new FilesystemError("invalid-note");
			else if (ch === "]") {
				closeIdx = i;
				break;
			}
		}
	}
	if (closeIdx < 0 || inQuote !== null) throw new FilesystemError("invalid-note");
	const trailing = trimmed.slice(closeIdx + 1).trim();
	if (trailing && !trailing.startsWith("#")) throw new FilesystemError("invalid-note");
	const inner = trimmed.slice(1, closeIdx).trim();
	if (!inner) return [];

	const items: string[] = [];
	let start = 0;
	inQuote = null;
	for (let i = 0; i <= inner.length; i++) {
		const ch = inner[i];
		if (i < inner.length) {
			if (inQuote === '"') {
				if (ch === "\\") {
					i++;
					continue;
				}
				if (ch === '"') inQuote = null;
				continue;
			}
			if (inQuote === "'") {
				if (ch === "'" && inner[i + 1] === "'") {
					i++;
					continue;
				}
				if (ch === "'") inQuote = null;
				continue;
			}
			if (ch === '"' || ch === "'") {
				inQuote = ch;
				continue;
			}
			if (ch !== ",") continue;
		}
		const segment = inner.slice(start, i).trim();
		if (!segment) throw new FilesystemError("invalid-note");
		items.push(parseYamlScalar(segment));
		start = i + 1;
	}
	return items;
}

function parseFrontMatterYaml(yamlText: string): Map<string, string | string[]> {
	const result = new Map<string, string | string[]>();
	const lines = yamlText.split("\n");
	let i = 0;
	while (i < lines.length) {
		const line = lines[i];
		if (!line.trim() || /^\s*#/.test(line)) {
			i++;
			continue;
		}
		if (/^\s/.test(line)) {
			throw new FilesystemError("invalid-note");
		}
		const match = /^([A-Za-z0-9_-]+)[ \t]*:(.*)$/.exec(line);
		if (!match) {
			throw new FilesystemError("invalid-note");
		}
		const key = match[1];
		if (result.has(key)) {
			throw new FilesystemError("invalid-note");
		}
		const rest = match[2].trim();
		if (!rest || rest.startsWith("#")) {
			// Possible block sequence or empty scalar or ignored nested block.
			const listItems: string[] = [];
			let j = i + 1;
			let sawNestedMap = false;
			while (j < lines.length) {
				const sub = lines[j];
				if (!sub.trim() || /^\s*#/.test(sub)) {
					j++;
					continue;
				}
				if (!/^[ \t]+/.test(sub)) break;
				const itemMatch = /^[ \t]+-[ \t]+(.*)$/.exec(sub);
				if (itemMatch) {
					if (sawNestedMap) throw new FilesystemError("invalid-note");
					listItems.push(parseYamlScalar(itemMatch[1]));
					j++;
					continue;
				}
				if (/^[ \t]+-[ \t]*$/.test(sub)) {
					throw new FilesystemError("invalid-note");
				}
				// Allow simple nested mapping only for ignored keys (never for retained fields), still checking for anchors/tags.
				if (!["id", "title", "periodo", "tags"].includes(key) && /^[ \t]+[A-Za-z0-9_-]+[ \t]*:/.test(sub)) {
					if (listItems.length > 0) throw new FilesystemError("invalid-note");
					sawNestedMap = true;
					const subVal = sub.slice(sub.indexOf(":") + 1).trim();
					if (subVal && !subVal.startsWith("#")) parseYamlScalar(subVal);
					j++;
					continue;
				}
				throw new FilesystemError("invalid-note");
			}
			result.set(key, listItems.length > 0 ? listItems : "");
			i = j;
			continue;
		}
		if (rest.startsWith("[")) {
			result.set(key, parseInlineArray(rest));
		} else {
			result.set(key, parseYamlScalar(rest));
		}
		i++;
	}
	return result;
}

function firstH1OutsideFences(body: string): string | null {
	let fenceChar: "`" | "~" | null = null;
	let fenceLen = 0;
	for (const line of body.split("\n")) {
		const trimmed = line.trimStart();
		if (fenceChar === null) {
			const openMatch = /^(`{3,}|~{3,})/.exec(trimmed);
			if (openMatch) {
				fenceChar = openMatch[1][0] as "`" | "~";
				fenceLen = openMatch[1].length;
				continue;
			}
			const h1 = /^#[ \t]+(.+?)(?:[ \t]+#+[ \t]*)?$/.exec(line);
			if (h1) {
				const candidate = h1[1].trim();
				if (candidate) return candidate;
			}
		} else {
			const closeRe =
				fenceChar === "`" ? new RegExp(`^\`{${fenceLen},}[ \\t]*$`) : new RegExp(`^~{${fenceLen},}[ \\t]*$`);
			if (closeRe.test(trimmed)) {
				fenceChar = null;
				fenceLen = 0;
			}
		}
	}
	return null;
}

export function parseMarkdownNote(
	raw: string,
	fileName: string,
	maxBodyChars: number = fsLimits.maxBodyChars,
): ParsedNote {
	// Normalize BOM and line endings.
	const normalized = raw
		.replace(/^\uFEFF/, "")
		.replace(/\r\n/g, "\n")
		.replace(/\r/g, "\n");
	let fields = new Map<string, string | string[]>();
	let body = normalized;

	if (/^---[ \t]*(?:\n|$)/.test(normalized)) {
		const firstNewline = normalized.indexOf("\n");
		if (firstNewline < 0) throw new FilesystemError("invalid-note");
		const afterOpen = normalized.slice(firstNewline + 1);
		const lines = afterOpen.split("\n");
		let closeLine = -1;
		for (let i = 0; i < lines.length; i++) {
			if (/^---[ \t]*$/.test(lines[i])) {
				closeLine = i;
				break;
			}
		}
		if (closeLine < 0) throw new FilesystemError("invalid-note");
		const headerText = lines.slice(0, closeLine).join("\n");
		if (Buffer.byteLength(headerText, "utf8") > fsLimits.maxFrontMatterBytes) {
			throw new FilesystemError("invalid-note");
		}
		fields = parseFrontMatterYaml(headerText);
		body = lines
			.slice(closeLine + 1)
			.join("\n")
			.replace(/^\n+/, "");
	}

	if (body.length > maxBodyChars) {
		throw new FilesystemError("limit-exceeded");
	}

	// Extract and validate retained fields only: id, title, periodo, tags.
	let id: string | null = null;
	if (fields.has("id")) {
		const rawId = fields.get("id");
		if (typeof rawId !== "string") throw new FilesystemError("invalid-note");
		const trimmed = rawId.trim();
		if (trimmed) {
			if (!NOTE_ID_PATTERN.test(trimmed)) throw new FilesystemError("invalid-note");
			id = trimmed;
		}
	}

	let explicitTitle = "";
	if (fields.has("title")) {
		const rawTitle = fields.get("title");
		if (typeof rawTitle !== "string") throw new FilesystemError("invalid-note");
		explicitTitle = rawTitle.trim();
	}

	let periodo: string | null = null;
	if (fields.has("periodo")) {
		const rawPeriodo = fields.get("periodo");
		if (typeof rawPeriodo !== "string") throw new FilesystemError("invalid-note");
		const trimmed = rawPeriodo.trim();
		if (trimmed) {
			if (trimmed.length > fsLimits.maxPeriodoChars) throw new FilesystemError("invalid-note");
			periodo = trimmed;
		}
	}

	const tags: string[] = [];
	if (fields.has("tags")) {
		const rawTags = fields.get("tags");
		if (!Array.isArray(rawTags)) {
			if (rawTags !== "") throw new FilesystemError("invalid-note");
		} else {
			const seenTags = new Set<string>();
			for (const item of rawTags) {
				const tag = item.trim();
				if (!tag) continue;
				if (tag.length > fsLimits.maxTagChars) throw new FilesystemError("invalid-note");
				if (!seenTags.has(tag)) {
					seenTags.add(tag);
					tags.push(tag);
				}
			}
			if (tags.length > fsLimits.maxTags) throw new FilesystemError("invalid-note");
		}
	}

	const baseFallback = basename(fileName).replace(/\.md$/i, "").normalize("NFC");
	const title = (explicitTitle || firstH1OutsideFences(body) || baseFallback || "Untitled").slice(
		0,
		fsLimits.maxTitleChars,
	);

	return { id, title, periodo, tags, body };
}

export function noteHash(note: Pick<ParsedNote, "title" | "body" | "periodo" | "tags">): string {
	return createHash("sha256")
		.update(JSON.stringify(["markdown", note.title, note.body, note.periodo, note.tags]))
		.digest("hex");
}

// --- Safe traversal and bounded concurrent reading ---

type CandidateFile = {
	fullPath: string;
	relPosixNfc: string;
	fileName: string;
};

async function collectCandidates(
	rootPath: string,
	excludeSet: Set<string>,
	limits: { maxDepth: number; maxVisitedEntries: number; maxNotes: number },
	signal: AbortSignal,
): Promise<{ candidates: CandidateFile[]; partial: boolean; skipped: number; issues: Set<string> }> {
	const candidates: CandidateFile[] = [];
	const issues = new Set<string>();
	let visited = 0;
	let partial = false;
	let skipped = 0;

	async function walk(dirPath: string, relPrefix: string, depth: number) {
		if (signal.aborted) return;
		if (depth > limits.maxDepth) {
			partial = true;
			issues.add("limit-exceeded");
			return;
		}
		let names: string[];
		try {
			names = (await readdir(dirPath)).sort();
		} catch (error) {
			const code = (error as NodeJS.ErrnoException)?.code;
			const fsCode = code === "EACCES" || code === "EPERM" ? "permission-denied" : "io-error";
			if (depth === 0) throw new FilesystemError(fsCode);
			partial = true;
			issues.add(fsCode);
			return;
		}
		for (const name of names) {
			if (signal.aborted) return;
			visited++;
			if (visited > limits.maxVisitedEntries) {
				partial = true;
				issues.add("limit-exceeded");
				return;
			}
			if (name.startsWith(".")) continue;
			const relPosixNfc = (relPrefix ? `${relPrefix}/${name}` : name).normalize("NFC");
			if (excludeSet.has(relPosixNfc)) continue;

			const fullPath = join(dirPath, name);
			let st: Awaited<ReturnType<typeof lstat>>;
			try {
				st = await lstat(fullPath);
			} catch (error) {
				const code = (error as NodeJS.ErrnoException)?.code;
				partial = true;
				issues.add(code === "EACCES" || code === "EPERM" ? "permission-denied" : "io-error");
				continue;
			}
			if (st.isSymbolicLink()) {
				skipped++;
				continue;
			}
			if (st.isDirectory()) {
				if (SKIPPED_DIRS.has(name)) continue;
				await walk(fullPath, relPosixNfc, depth + 1);
				if (visited > limits.maxVisitedEntries) return;
			} else if (st.isFile()) {
				if (!/\.md$/i.test(name)) continue;
				if (candidates.length >= limits.maxNotes) {
					partial = true;
					issues.add("limit-exceeded");
					skipped++;
					continue;
				}
				candidates.push({ fullPath, relPosixNfc, fileName: name });
			} else {
				// Non-regular file (FIFO, socket, device) — skip safely.
				skipped++;
			}
		}
	}

	await walk(rootPath, "", 0);
	return { candidates, partial, skipped, issues };
}

async function readRegularFileOnce(
	fullPath: string,
	relPath: string,
	maxFileBytes: number,
	remainingBytes: () => number,
	consumeBytes: (n: number) => void,
	attempt: number,
	beforeRestat?: (relPath: string, attempt: number) => Promise<void> | void,
): Promise<{ status: "ok"; buffer: Buffer } | { status: "unstable" }> {
	const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
	let fh: Awaited<ReturnType<typeof open>>;
	try {
		fh = await open(fullPath, flags);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code === "ELOOP") throw new FilesystemError("symlink-blocked");
		if (code === "EACCES" || code === "EPERM") throw new FilesystemError("permission-denied");
		throw new FilesystemError("io-error");
	}
	try {
		const st1 = await fh.stat();
		if (!st1.isFile()) throw new FilesystemError("io-error");
		if (st1.size > maxFileBytes || st1.size > remainingBytes()) {
			throw new FilesystemError("limit-exceeded");
		}
		const chunks: Buffer[] = [];
		let readTotal = 0;
		const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, Math.max(1, maxFileBytes)));
		while (true) {
			const { bytesRead } = await fh.read(chunkBuf, 0, chunkBuf.length, readTotal);
			if (bytesRead === 0) break;
			readTotal += bytesRead;
			if (readTotal > maxFileBytes || readTotal > remainingBytes()) {
				throw new FilesystemError("limit-exceeded");
			}
			chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
		}
		if (beforeRestat) await beforeRestat(relPath, attempt);
		const st2 = await fh.stat();
		if (
			!st2.isFile() ||
			st2.dev !== st1.dev ||
			st2.ino !== st1.ino ||
			st2.size !== st1.size ||
			st2.mtimeMs !== st1.mtimeMs ||
			readTotal !== st2.size
		) {
			return { status: "unstable" };
		}
		consumeBytes(readTotal);
		return { status: "ok", buffer: Buffer.concat(chunks, readTotal) };
	} finally {
		await fh.close();
	}
}

export async function previewFolder(
	collectionRoot: string,
	rootId: string,
	options: FsOptions = {},
	signal = new AbortController().signal,
): Promise<FolderPreview> {
	const { root } = await verifyRootAuthorization(collectionRoot, rootId, null, null, options);
	const excludeSet = new Set(root.exclude);
	const { candidates, partial } = await collectCandidates(
		root.path,
		excludeSet,
		{
			maxDepth: options.maxDepth ?? fsLimits.maxDepth,
			maxVisitedEntries: options.maxVisitedEntries ?? fsLimits.maxVisitedEntries,
			maxNotes: options.maxNotes ?? fsLimits.maxNotes,
		},
		signal,
	);
	return {
		rootId: root.id,
		name: root.name,
		noteCount: candidates.length,
		exclusions: root.exclude,
		truncated: partial,
		warning: FOLDER_PRIVACY_WARNING,
	};
}

export async function scanFolder(
	collectionRoot: string,
	rootId: string,
	boundPath: string | null,
	boundIdentity: string | null,
	options: FsOptions = {},
	signal = new AbortController().signal,
): Promise<ScanResult> {
	const { root, identity } = await verifyRootAuthorization(collectionRoot, rootId, boundPath, boundIdentity, options);
	const excludeSet = new Set(root.exclude);
	const maxFileBytes = options.maxFileBytes ?? fsLimits.maxFileBytes;
	const maxBodyChars = options.maxBodyChars ?? fsLimits.maxBodyChars;
	const maxTotalBytes = options.maxTotalBytes ?? fsLimits.maxTotalBytes;
	const maxConcurrentReads = options.maxConcurrentReads ?? fsLimits.maxConcurrentReads;

	const walked = await collectCandidates(
		root.path,
		excludeSet,
		{
			maxDepth: options.maxDepth ?? fsLimits.maxDepth,
			maxVisitedEntries: options.maxVisitedEntries ?? fsLimits.maxVisitedEntries,
			maxNotes: options.maxNotes ?? fsLimits.maxNotes,
		},
		signal,
	);
	let partial = walked.partial;
	let skipped = walked.skipped;
	const issues = walked.issues;
	let totalBytes = 0;

	const queue = [...walked.candidates];
	const parsed: ScannedNote[] = [];

	const worker = async () => {
		while (!signal.aborted) {
			const candidate = queue.shift();
			if (!candidate) return;
			try {
				let readResult = await readRegularFileOnce(
					candidate.fullPath,
					candidate.relPosixNfc,
					maxFileBytes,
					() => maxTotalBytes - totalBytes,
					(n) => {
						totalBytes += n;
					},
					1,
					options.beforeRestat,
				);
				if (readResult.status === "unstable") {
					readResult = await readRegularFileOnce(
						candidate.fullPath,
						candidate.relPosixNfc,
						maxFileBytes,
						() => maxTotalBytes - totalBytes,
						(n) => {
							totalBytes += n;
						},
						2,
						options.beforeRestat,
					);
				}
				if (readResult.status === "unstable") {
					partial = true;
					skipped++;
					issues.add("io-error");
					continue;
				}
				let text: string;
				try {
					text = new TextDecoder("utf-8", { fatal: true }).decode(readResult.buffer);
				} catch {
					partial = true;
					skipped++;
					issues.add("invalid-note");
					continue;
				}
				const note = parseMarkdownNote(text, candidate.fileName, maxBodyChars);
				const externalKey = note.id ? `id:${note.id}` : `path:${candidate.relPosixNfc}`;
				parsed.push({
					externalKey,
					locator: candidate.relPosixNfc,
					title: note.title,
					periodo: note.periodo,
					tags: note.tags,
					body: note.body,
					hash: noteHash(note),
				});
			} catch (error) {
				partial = true;
				skipped++;
				if (error instanceof FilesystemError) {
					issues.add(error.code);
				} else {
					issues.add("io-error");
				}
			}
		}
	};

	await Promise.all(Array.from({ length: Math.min(maxConcurrentReads, Math.max(1, queue.length)) }, worker));

	// Detect duplicate external keys before returning — pick no winner, preserve last valid version.
	const keyCounts = new Map<string, number>();
	for (const note of parsed) {
		keyCounts.set(note.externalKey, (keyCounts.get(note.externalKey) ?? 0) + 1);
	}
	const notes: ScannedNote[] = [];
	for (const note of parsed) {
		if ((keyCounts.get(note.externalKey) ?? 0) > 1) {
			partial = true;
			skipped++;
			issues.add("identity-conflict");
			continue;
		}
		notes.push(note);
	}
	// Deterministic order by externalKey.
	notes.sort((a, b) => (a.externalKey < b.externalKey ? -1 : a.externalKey > b.externalKey ? 1 : 0));

	return {
		rootIdentity: identity,
		canonicalPath: root.canonicalPath,
		notes,
		partial,
		skipped,
		issues: [...issues],
	};
}
