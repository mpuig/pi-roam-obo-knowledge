import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
// Roam 1.12 inlines harness modules from its own install. Keep the host SDK outside the tested plugin.
export function stage() {
	const root = mkdtempSync(join(tmpdir(), "knowledge-host-"));
	const plugin = join(root, "plugin");
	symlinkSync(resolve("node_modules"), join(root, "node_modules"), "dir");
	for (const file of [
		"contract.ts",
		"plugin.ts",
		"server.ts",
		"web.tsx",
		"worker.ts",
		"library.module.css",
		"lib",
		"examples",
		"plugin.json",
		"package.json",
		"test",
	])
		cpSync(file, join(plugin, file), { recursive: true });
	const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
	for (const [path, meta] of Object.entries<{ dev?: boolean }>(lock.packages))
		if (path && !meta.dev && !path.includes("/node_modules/")) cpSync(path, join(plugin, path), { recursive: true });
	return { plugin, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}
if (import.meta.main) {
	const { plugin, cleanup } = stage();
	try {
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				"@earendil-works/pi-roam/v1/testing/register",
				"--test",
				"--test-timeout=120000",
				"--test-force-exit",
				"test/*.test.tsx",
			],
			{ cwd: plugin, stdio: "inherit" },
		);
		process.exitCode = result.status ?? 1;
	} finally {
		cleanup();
	}
}
