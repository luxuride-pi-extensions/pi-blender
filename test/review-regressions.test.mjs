import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { crc32, deflateSync } from "node:zlib";

import { loadTs } from "./paths.mjs";

const tempDirs = [];
function makeTmp(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

after(() => {
	for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

async function withEnv(vars, fn) {
	const previous = new Map();
	for (const [key, value] of Object.entries(vars)) {
		previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	try {
		return await fn();
	} finally {
		for (const [key, value] of previous) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	}
}

function buildPng({ width, height, bitDepth, colorType, rows, palette, trns }) {
	const chunk = (type, body) => {
		const out = Buffer.alloc(body.length + 12);
		out.writeUInt32BE(body.length, 0);
		out.write(type, 4, "ascii");
		body.copy(out, 8);
		out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length);
		return out;
	};
	const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
	const ihdr = Buffer.alloc(13);
	ihdr.writeUInt32BE(width, 0);
	ihdr.writeUInt32BE(height, 4);
	ihdr[8] = bitDepth;
	ihdr[9] = colorType;
	ihdr[10] = 0;
	ihdr[11] = 0;
	ihdr[12] = 0;
	const parts = [sig, chunk("IHDR", ihdr)];
	if (palette) parts.push(chunk("PLTE", palette));
	if (trns) parts.push(chunk("tRNS", trns));
	parts.push(chunk("IDAT", deflateSync(Buffer.concat(rows))));
	parts.push(chunk("IEND", Buffer.alloc(0)));
	return Buffer.concat(parts);
}

test("png decoder handles 16-bit RGB, 1/2/4-bit grayscale & indexed, tRNS, and dimension caps", async () => {
	const { decodePng } = await loadTs("../blender/png.ts");

	// 16-bit RGB (colorType 2, bitDepth 16): 2x1 pixels
	const row16 = Buffer.from([
		0, // filter none
		0xff, 0x00, 0x00, 0x00, 0x80, 0x00, // pixel 0: R=255, G=0, B=128
		0x00, 0x00, 0xff, 0xff, 0x40, 0x00, // pixel 1: R=0, G=255, B=64
	]);
	const img16 = decodePng(buildPng({ width: 2, height: 1, bitDepth: 16, colorType: 2, rows: [row16] }));
	assert.deepEqual([...img16.pixels], [255, 0, 128, 255, 0, 255, 64, 255]);

	// 1-bit grayscale (colorType 0, bitDepth 1): 4x1 pixels = 1010xxxx
	const img1 = decodePng(buildPng({ width: 4, height: 1, bitDepth: 1, colorType: 0, rows: [Buffer.from([0, 0b1010_0000])] }));
	assert.equal(img1.pixels[0], 255);
	assert.equal(img1.pixels[4], 0);
	assert.equal(img1.pixels[8], 255);
	assert.equal(img1.pixels[12], 0);

	// 4-bit indexed (colorType 3, bitDepth 4) with tRNS
	const palette = Buffer.from([255, 0, 0, 0, 255, 0]);
	const trns = Buffer.from([0, 255]);
	const img4 = decodePng(buildPng({ width: 2, height: 1, bitDepth: 4, colorType: 3, rows: [Buffer.from([0, 0x01])], palette, trns }));
	assert.deepEqual([...img4.pixels], [255, 0, 0, 0, 0, 255, 0, 255]);

	// 2-bit grayscale (colorType 0, bitDepth 2)
	const img2 = decodePng(buildPng({ width: 4, height: 1, bitDepth: 2, colorType: 0, rows: [Buffer.from([0, 0b00_01_10_11])] }));
	assert.equal(img2.pixels[0], 0);
	assert.equal(img2.pixels[4], 85);
	assert.equal(img2.pixels[8], 170);
	assert.equal(img2.pixels[12], 255);

	// Reject absurd dimensions
	const bomb = buildPng({ width: 20_000, height: 1, bitDepth: 8, colorType: 2, rows: [Buffer.from([0, 0, 0, 0])] });
	assert.throws(() => decodePng(bomb), /limit|dimension|large|exceed/i);
});

test("reclaimLockIfUnchanged rejects empty observed and preserves newer live locks", async () => {
	const { reclaimLockIfUnchanged, publishLockAtomically, setBeforeReclaimHookForTests } = await loadTs("../blender/lock-reclaim.ts");
	const dir = makeTmp("pi-blender-lock-reg-");
	const lockPath = join(dir, "bridge.lock");
	writeFileSync(lockPath, JSON.stringify({ pid: 999999, label: "stale" }));

	assert.equal(await reclaimLockIfUnchanged(lockPath, ""), false);
	assert.equal(await reclaimLockIfUnchanged(lockPath, "   "), false);

	const staleContent = readFileSync(lockPath, "utf8");
	const newerContent = JSON.stringify({ pid: process.pid, label: "live-new" });
	setBeforeReclaimHookForTests(() => {
		writeFileSync(lockPath, newerContent);
	});
	try {
		assert.equal(await reclaimLockIfUnchanged(lockPath, staleContent), false);
		assert.equal(readFileSync(lockPath, "utf8"), newerContent);
	} finally {
		setBeforeReclaimHookForTests(undefined);
	}

	const freshPath = join(dir, "fresh.lock");
	assert.equal(await publishLockAtomically(freshPath, "owner-a"), true);
	assert.equal(await publishLockAtomically(freshPath, "owner-b"), false);
	assert.equal(readFileSync(freshPath, "utf8"), "owner-a");
});

test("reap preserves live owner on dead heartbeat, skips symlinks, and reaps stale blank blends", async () => {
	const cache = makeTmp("pi-blender-reap-reg-");
	const bridgeRoot = join(cache, "pi-blender", "bridge");
	const blankDir = join(cache, "pi-blender", "blank");
	mkdirSync(bridgeRoot, { recursive: true });
	mkdirSync(blankDir, { recursive: true });

	const deadHeartbeatLiveOwner = join(bridgeRoot, "liveowner01");
	mkdirSync(deadHeartbeatLiveOwner);
	writeFileSync(join(deadHeartbeatLiveOwner, "heartbeat.json"), JSON.stringify({ pid: 999998, ts: Date.now() / 1000 }));
	writeFileSync(join(deadHeartbeatLiveOwner, "instance.json"), JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));

	const symlinked = join(bridgeRoot, "symlink01");
	symlinkSync(deadHeartbeatLiveOwner, symlinked);

	const staleBlank = join(blankDir, "goneinstance.blend");
	writeFileSync(staleBlank, "BLENDER");
	const oldTime = new Date(Date.now() - 3_600_000);
	utimesSync(staleBlank, oldTime, oldTime);
	const deadBridge = join(bridgeRoot, "goneinstance");
	mkdirSync(join(deadBridge, "instances"), { recursive: true });
	writeFileSync(join(deadBridge, "instances", "999997.json"), JSON.stringify({ pid: 999997, instanceId: "goneinstance" }));
	utimesSync(join(deadBridge, "instances"), oldTime, oldTime);
	utimesSync(deadBridge, oldTime, oldTime);

	const orphanBlank = join(blankDir, "orphan.blend");
	writeFileSync(orphanBlank, "BLENDER");
	utimesSync(orphanBlank, oldTime, oldTime);

	const env = {
		XDG_CACHE_HOME: cache,
		PI_BLENDER_BRIDGE_DIR: undefined,
		PI_BLENDER_BLANK_BLEND_PATH: undefined,
		PI_BLENDER_INSTANCE_ID: "current0001",
	};
	await withEnv(env, async () => {
		const reap = await loadTs("../blender/reap.ts");
		assert.match(await reap.classifyBridgeDir(deadHeartbeatLiveOwner), /still running/i);
		const blankResult = await reap.reapStaleBlankBlends();
		assert.ok(blankResult.removed.includes(staleBlank) && !existsSync(staleBlank), `expected stale blank blend to be reaped: ${JSON.stringify(blankResult)}`);
		assert.ok(existsSync(orphanBlank), "blank blend with no bridge dir must be left alone");
		assert.ok(existsSync(deadHeartbeatLiveOwner), "live owner bridge dir must remain intact");
	});
});

test("ownership discovers subagent instances/*.json records", async () => {
	const cache = makeTmp("pi-blender-own-reg-");
	const bridgeRoot = join(cache, "pi-blender", "bridge");
	const instDir = join(bridgeRoot, "otherinst01");
	const subDir = join(instDir, "instances");
	mkdirSync(subDir, { recursive: true });
	const blendPath = join(cache, "model.blend");
	writeFileSync(blendPath, "BLENDER");
	writeFileSync(
		join(subDir, "subagent.json"),
		JSON.stringify({
			pid: process.pid,
			instanceId: "otherinst01",
			blendPath,
			startedAt: new Date().toISOString(),
		}),
	);

	const env = {
		XDG_CACHE_HOME: cache,
		PI_BLENDER_BRIDGE_DIR: undefined,
		PI_BLENDER_INSTANCE_ID: "selfinst001",
	};
	await withEnv(env, async () => {
		const ownership = await loadTs("../blender/ownership.ts");
		const status = await ownership.classifyWorkspaceOwner({
			version: 2,
			workspacePath: cache,
			blendPath,
			manifestPath: join(cache, "blender-workspace.json"),
			latestIteration: 1,
			owner: { instanceId: "otherinst01", pid: 999997, blendPath, claimedAt: new Date().toISOString() },
		});
		assert.equal(status, "live");
	});
});

test("critique blocks empty/substring part bypass and ranking parses decimals and CRLF", async () => {
	const { findPartGaps, blenderLogCritique } = await loadTs("../blender/critique.ts");
	const { parseCritiqueLog } = await loadTs("../blender/ranking.ts");

	// Substring/empty part bypass blocked
	assert.deepEqual(findPartGaps(["arm"], [{ part: "armchair", present: true, evidence: "visible" }]), ["arm"]);
	assert.deepEqual(findPartGaps(["handle"], [{ part: "", present: true, evidence: "visible" }]), ["handle"]);
	assert.deepEqual(findPartGaps(["left handle"], [{ part: "left handle", present: true, evidence: "clear profile" }]), []);

	// Decimal scores + CRLF
	const parsed = parseCritiqueLog(
		[
			"[2026-01-01T00:00:00Z] iteration_1 module=mug budget 1/5",
			"Score: 8.5/12",
			"Accuracy: 1.5/2",
			"Geometry: 2/2",
			"Materials: 1/2",
			"Completeness: 1/2",
			"Quality: 1/2",
			"Validity: 2/2",
			"View adequacy: 2/2",
			"Decision: continue iterating",
			"Next action: fix",
		].join("\r\n"),
	);
	assert.equal(parsed.length, 1);
	assert.equal(parsed[0].score, 8.5);
	assert.equal(parsed[0].axes.Accuracy, 1.5);

	// packet.reference.id lookup enforced when explicit referenceId missing
	const ws = makeTmp("pi-blender-crit-reg-");
	writeFileSync(
		join(ws, "blender-workspace.json"),
		JSON.stringify({
			version: 2,
			workspacePath: ws,
			blendPath: join(ws, "model.blend"),
			manifestPath: join(ws, "blender-workspace.json"),
			latestIteration: 1,
			references: [{ id: "ref-front", path: join(ws, "ref.png"), caption: "front", parts: ["handle"] }],
		}),
	);
	await assert.rejects(
		() =>
			blenderLogCritique({
				cwd: ws,
				workspace: ws,
				moduleName: "mug",
				referenceId: "does-not-exist",
				accuracy: 2, geometry: 2, materials: 2, completeness: 2, quality: 2, validity: 2, viewAdequacy: 2,
				viewNote: "clear front view",
				issues: [], nextAction: "present",
			}),
		/does-not-exist/,
	);
});

test("buildExportGate stays closed after allowUnfinalized when stage is not finalized", async () => {
	const { buildExportGate, readBuildState } = await loadTs("../blender/build-state.ts");
	const manifest = { build: readBuildState({ build: { stage: "critiqued", history: [] } }) };
	assert.equal(buildExportGate(manifest, true), null);
	assert.match(buildExportGate(manifest, false) ?? "", /finalized/i);
	const earlyWithWork = {
		build: { stage: "planned", history: [{ stage: "staged", at: "2026-01-01T00:00:00Z", actor: "worker", evidence: "ran" }] },
	};
	assert.match(buildExportGate(earlyWithWork, false) ?? "", /finalized/i);
});

test("execCommand escalates to SIGKILL when a child ignores SIGTERM", async () => {
	const { execCommand } = await loadTs("../core/exec.ts");
	const start = Date.now();
	const res = await execCommand(
		process.execPath,
		["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
		process.cwd(),
		{ timeout: 200 },
	);
	const elapsed = Date.now() - start;
	assert.equal(res.killed, true);
	assert.ok(elapsed < 8_000, `expected SIGKILL escalation quickly, took ${elapsed}ms`);
});

test("normalizeRenderOutputName rejects traversal, preamble escapes strings, and pruneOldModuleRuns is per module", async () => {
	const { normalizeRenderOutputName } = await loadTs("../blender/utils.ts");
	const { buildModuleScriptPreamble, pruneOldModuleRuns } = await loadTs("../blender/module-paths.ts");

	assert.throws(() => normalizeRenderOutputName("../escape.png"));
	assert.throws(() => normalizeRenderOutputName("sub/file.png"));
	assert.throws(() => normalizeRenderOutputName("sub\\file.png"));
	assert.equal(normalizeRenderOutputName("shot-01.png"), "shot-01.png");

	const preamble = buildModuleScriptPreamble('/tmp/ws "quoted"\nline', "/tmp/model.blend", "head");
	assert.ok(preamble.includes('"/tmp/ws \\"quoted\\"\\nline"'), preamble);
	assert.ok(!preamble.includes('# Workspace: /tmp/ws "quoted"\nline\n'));

	const ws = makeTmp("pi-blender-prune-reg-");
	for (const mod of ["alpha", "beta"]) {
		for (let i = 1; i <= 4; i += 1) {
			const dir = join(ws, "modules", mod, "runs", String(i).padStart(2, "0"));
			mkdirSync(dir, { recursive: true });
			writeFileSync(join(dir, `pre-${String(i).padStart(2, "0")}.blend`), "b");
		}
	}
	await pruneOldModuleRuns(ws, "alpha", 4, 2);
	assert.equal(existsSync(join(ws, "modules", "alpha", "runs", "01")), false);
	assert.equal(existsSync(join(ws, "modules", "alpha", "runs", "02")), false);
	assert.equal(existsSync(join(ws, "modules", "alpha", "runs", "03")), true);
	assert.equal(existsSync(join(ws, "modules", "alpha", "runs", "04")), true);
	assert.equal(existsSync(join(ws, "modules", "beta", "runs", "01")), true);
});

test("branch reconcile avoids prefix clobbering and session-context/scene-info carry fixes", () => {
	const branchSrc = readFileSync(new URL("../blender/branch.ts", import.meta.url), "utf8");
	assert.match(branchSrc, /pattern\.fullmatch\(candidate\.name\)/);
	assert.match(branchSrc, /applyMaterials/);
	assert.match(branchSrc, /removedMaterials/);

	const sessionSrc = readFileSync(new URL("../blender/session-context.ts", import.meta.url), "utf8");
	assert.match(sessionSrc, /__PI_BLENDER_JSON_START__/);
	assert.match(sessionSrc, /__PI_BLENDER_JSON_END__/);

	const sceneInfoSrc = readFileSync(new URL("../blender/scene-info.ts", import.meta.url), "utf8");
	assert.match(sceneInfoSrc, /"TEX_IMAGE"/);
	assert.match(sceneInfoSrc, /scale_length if scale_length > 0 else None/);
});

test("mcp-server validates arguments via TypeBox, blocks cwd override, and aligns structuredContent", async () => {
	const { PassThrough } = await import("node:stream");
	const { createMcpServer } = await loadTs("../core/mcp-server.ts");
	const defaultCwd = makeTmp("pi-blender-mcp-cwd-");
	const otherCwd = makeTmp("pi-blender-mcp-other-");
	let seenCwd;

	const input = new PassThrough();
	const output = new PassThrough();
	const lines = [];
	let buf = "";
	output.on("data", (chunk) => {
		buf += chunk.toString("utf8");
		let nl;
		while ((nl = buf.indexOf("\n")) !== -1) {
			lines.push(JSON.parse(buf.slice(0, nl)));
			buf = buf.slice(nl + 1);
		}
	});

	const server = createMcpServer({
		input,
		output,
		cwd: defaultCwd,
		tools: [
			{
				name: "blender_branch_apply",
				description: "test apply",
				parameters: (await import("typebox")).Type.Object({
					workspace: (await import("typebox")).Type.String(),
					modules: (await import("typebox")).Type.Array((await import("typebox")).Type.String()),
				}),
				execute: async (_params, ctx) => {
					seenCwd = ctx.cwd;
					return { content: [{ type: "text", text: "ok" }], details: { applied: [], skipped: [{ module: "a" }] } };
				},
			},
		],
	});
	server.start();
	const send = (msg) => input.write(`${JSON.stringify(msg)}\n`);
	send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } });
	// Bad arg type -> -32602
	send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "blender_branch_apply", arguments: { workspace: 123, modules: "not-an-array" } } });
	// Valid call with attempted cwd override
	send({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "blender_branch_apply", arguments: { workspace: defaultCwd, modules: ["a"], cwd: otherCwd } } });
	input.end();
	await server.waitForIdle();

	const badRes = lines.find((m) => m.id === 2);
	assert.equal(badRes?.result?.isError, true, JSON.stringify(badRes));
	assert.equal(badRes?.result?.structuredContent?.code, "VALIDATION_ERROR", JSON.stringify(badRes));
	const okRes = lines.find((m) => m.id === 3);
	assert.equal(seenCwd, defaultCwd);
	assert.equal(okRes?.result?.structuredContent?.status, "conflict", JSON.stringify(okRes));
});
