import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { BRIDGE_ASSETS_DIR, BRIDGE_PROBES_DIR, detectBlenderArgv } from "./paths.mjs";
import test from "node:test";

const argv = detectBlenderArgv();
test("sculpt strokes are local, closed and reproducible", { skip: argv ? false : "no headless Blender available" }, () => {
	const result = spawnSync(
		argv[0],
		[...argv.slice(1), "--background", "--python", join(BRIDGE_PROBES_DIR, "sculpt-strokes.py")],
		{ encoding: "utf8", timeout: 180_000, env: { ...process.env, PYTHONPATH: BRIDGE_ASSETS_DIR } },
	);
	const output = `${result.stdout}\n${result.stderr}`;
	assert.equal(result.status, 0, output);
	const line = result.stdout.split("\n").find((entry) => entry.trim().startsWith('{"ok"'));
	assert.ok(line, `no result line in ${output}`);
	const parsed = JSON.parse(line);
	assert.equal(parsed.ok, true, JSON.stringify(parsed.checks));
});
