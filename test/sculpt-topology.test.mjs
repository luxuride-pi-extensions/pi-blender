import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import { BRIDGE_PROBES_DIR, detectBlenderArgv } from "./paths.mjs";
import test from "node:test";

const argv = detectBlenderArgv();
test("density pass reports the geometry it leaves", { skip: argv ? false : "no headless Blender available" }, () => {
	const result = spawnSync(
		argv[0],
		[...argv.slice(1), "--background", "--python", join(BRIDGE_PROBES_DIR, "sculpt-topology.py")],
		{ encoding: "utf8", timeout: 180_000 },
	);
	const output = `${result.stdout}\n${result.stderr}`;
	assert.equal(result.status, 0, output);
	const line = result.stdout.split("\n").find((entry) => entry.trim().startsWith('{"ok"'));
	assert.ok(line, `no result line in ${output}`);
	assert.equal(JSON.parse(line).ok, true, output);
});
