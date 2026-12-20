/**
 * Which pi instance owns a workspace, and who may touch it.
 *
 * Every pi process has a private bridge dir and therefore a private Blender UI
 * (see config.ts). That isolation is what makes two instances safe to run at
 * once — but it also means a second instance opening the same workspace opens
 * the SAME model.blend in a SECOND Blender. Two UIs on one file overwrite each
 * other on save, and neither knows the other exists: the second one silently
 * replaces the first one's work with a stale copy.
 *
 * So a workspace records which instance claimed it, and a live peer is
 * refused rather than shared. Sharing was considered and rejected: one UI
 * driven from two sessions has no owner for "what is selected" or "is this
 * dirty", the ambiguity the whole snapshot mechanism exists to prevent, and a
 * routing layer to send each request to the right UI is a large change for a
 * case the user does not want.
 *
 * The check is deliberately cheap and deliberately forgiving:
 *
 *   self    — our claim, do nothing.
 *   live    — a peer's pi is running with a live UI on this blend. REFUSE.
 *   dead    — nothing is answering. Take over silently.
 *   unknown — the claim is unreadable or names no live peer. Take over.
 *
 * "Take over silently" is right because a dead claim is not a fact about the
 * workspace any more: the process that wrote it is gone, so the file on disk is
 * whatever that process last saved and nobody is watching it. A claim that can
 * never block anyone is worse than no claim at all, because it makes a crashed
 * session look like a locked one.
 */

import { realpathSync } from "node:fs";
import { readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { getBlenderBridgeRootDir, getBlenderInstanceId, hasBridgeDirOverride } from "../config.js";
import { isHeartbeatFresh, isHeartbeatPidAlive, pidIsRunning, readHeartbeatBlendPath } from "./liveness.js";
import type { BlenderWorkspaceManifest, WorkspaceOwner } from "./types.js";

/** What the recorded claim means right now. */
export type OwnerLiveness = "self" | "live" | "dead" | "unknown";

export interface LiveOwnerInfo {
	instanceId: string;
	pid: number;
	bridgeDir: string;
	claimedAt: string;
	blendPath: string;
}

function toPid(value: unknown): number | null {
	return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

const INSTANCE_ID_RE = /^[A-Za-z0-9._-]+$/;

function isValidInstanceId(value: unknown): value is string {
	return (
		typeof value === "string" &&
		value.length > 0 &&
		value !== "." &&
		value !== ".." &&
		INSTANCE_ID_RE.test(value)
	);
}

function canonicalBlendPath(filePath: string): string {
	const abs = resolve(filePath);
	try {
		return realpathSync(abs);
	} catch {
		return abs;
	}
}

async function readOwnerPidsForDir(bridgeDir: string): Promise<number[]> {
	const pids: number[] = [];
	const addParsed = (raw: string): void => {
		try {
			const parsed: unknown = JSON.parse(raw);
			if (typeof parsed === "object" && parsed !== null) {
				const pid = toPid((parsed as { pid?: unknown }).pid);
				if (pid !== null && !pids.includes(pid)) pids.push(pid);
			}
		} catch {
			// Ignore unreadable records.
		}
	};
	try {
		const entries = await readdir(join(bridgeDir, "instances"));
		for (const entry of entries) {
			if (!entry.endsWith(".json")) continue;
			try {
				addParsed(await readFile(join(bridgeDir, "instances", entry), "utf-8"));
			} catch {
				// Entry vanished between readdir and readFile.
			}
		}
	} catch {
		// No instances/ directory yet; fall back to instance.json below.
	}
	try {
		addParsed(await readFile(join(bridgeDir, "instance.json"), "utf-8"));
	} catch {
		// No legacy instance.json.
	}
	return pids;
}

/**
 * Classify a workspace's recorded owner.
 *
 * A beating UI holding this blend is always live. Otherwise, any running owner
 * recorded in `instances/*.json` or `instance.json` keeps the workspace owned.
 */
export async function classifyWorkspaceOwner(manifest: BlenderWorkspaceManifest): Promise<OwnerLiveness> {
	const owner = manifest.owner;
	if (!owner || !isValidInstanceId(owner.instanceId) || toPid(owner.pid) === null) return "unknown";
	if (owner.instanceId === getBlenderInstanceId()) return "self";

	if (hasBridgeDirOverride()) {
		const bridgeDir = getBlenderBridgeRootDir();
		if (isLiveUiHolding(bridgeDir, manifest.blendPath)) return "live";
		return pidIsRunning(owner.pid) ? "live" : "dead";
	}

	const bridgeDir = join(getBlenderBridgeRootDir(), owner.instanceId);
	// A beating UI holding this exact blend is always live, even if the owning
	// pi exited or a subagent overwrote instance.json.
	if (isLiveUiHolding(bridgeDir, manifest.blendPath)) return "live";

	const recordedPids = await readOwnerPidsForDir(bridgeDir);
	if (recordedPids.length === 0) return "dead";

	// If any recorded owner process for this session tree is running, treat the
	// workspace as owned (even if its UI hasn't started or temporarily crashed).
	if (recordedPids.some((pid) => pidIsRunning(pid))) return "live";
	return "dead";
}

/**
 * Whether a bridge dir's UI is provably up and holding `blendPath`.
 *
 * A beat with a confirmed dead pid is a crash, not a UI. A heartbeat with no
 * usable pid is the legacy pre-pid format, which cannot be trusted to name a
 * blend, so it does not count as holding anything.
 */
function isLiveUiHolding(bridgeDir: string, blendPath: string): boolean {
	if (!isHeartbeatFresh(bridgeDir) || !isHeartbeatPidAlive(bridgeDir)) return false;
	const liveBlendPath = readHeartbeatBlendPath(bridgeDir);
	if (!liveBlendPath) return false;
	return canonicalBlendPath(liveBlendPath) === canonicalBlendPath(blendPath);
}

/** Details for the refusal message, or null when there is no live peer. */
export async function describeLiveOwner(manifest: BlenderWorkspaceManifest): Promise<LiveOwnerInfo | null> {
	if ((await classifyWorkspaceOwner(manifest)) !== "live" || !manifest.owner) return null;
	return {
		instanceId: manifest.owner.instanceId,
		pid: manifest.owner.pid,
		// Under a pinned bridge dir this IS the bridge dir, not a per-instance
		// subdir of it — the same reason classifyWorkspaceOwner skips the
		// instance.json lookup there.
		bridgeDir: hasBridgeDirOverride() ? getBlenderBridgeRootDir() : join(getBlenderBridgeRootDir(), manifest.owner.instanceId),
		claimedAt: manifest.owner.claimedAt,
		blendPath: manifest.owner.blendPath,
	};
}

/** The claim this process writes. */
export function buildWorkspaceOwner(blendPath: string): WorkspaceOwner {
	return {
		instanceId: getBlenderInstanceId(),
		pid: process.pid,
		blendPath,
		claimedAt: new Date().toISOString(),
	};
}

/**
 * Every OTHER live instance whose UI currently has `blendPath` open.
 *
 * This is the read-only counterpart to the refusal below, and it answers a
 * question the manifest cannot: not "who claimed this workspace" but "is anyone
 * else looking at this file right now". The two differ -- a peer's UI can hold
 * the blend while its manifest claim is stale, and a claim can be live while the
 * UI sits on a different file because the user opened something else by hand.
 *
 * Read from heartbeats rather than claims, because a beating UI is the actual
 * evidence of possession. An instance dir with no instance.json is still
 * reported (pid 0): the UI is provably up, and hiding it would be the one case
 * where a duplicate window matters most.
 */
export async function findLiveOwnersOfBlend(blendPath: string): Promise<LiveOwnerInfo[]> {
	// A pinned bridge dir has no sibling instance dirs to enumerate, so this
	// scheme is off entirely; "no peers" is the honest answer there.
	if (hasBridgeDirOverride()) return [];

	const root = getBlenderBridgeRootDir();
	const self = getBlenderInstanceId();
	let entries: string[];
	try {
		entries = await readdir(root);
	} catch {
		return [];
	}

	const found: LiveOwnerInfo[] = [];
	for (const entry of entries) {
		if (entry === self) continue;
		const bridgeDir = join(root, entry);
		// A beating heartbeat with a confirmed dead pid is a crash, not a peer.
		if (!isHeartbeatFresh(bridgeDir) || !isHeartbeatPidAlive(bridgeDir)) continue;
		const liveBlend = readHeartbeatBlendPath(bridgeDir);
		if (!liveBlend || canonicalBlendPath(liveBlend) !== canonicalBlendPath(blendPath)) continue;

		let pid = 0;
		try {
			const parsed: unknown = JSON.parse(await readFile(join(bridgeDir, "instance.json"), "utf-8"));
			if (typeof parsed === "object" && parsed !== null) {
				pid = toPid((parsed as { pid?: unknown }).pid) ?? 0;
			}
		} catch {
			pid = 0;
		}
		found.push({ instanceId: entry, pid, bridgeDir, claimedAt: "", blendPath });
	}
	return found;
}

/**
 * Refuse a workspace another live instance is driving.
 *
 * Called from the one chokepoint every workspace tool goes through, because a
 * guard that only some callers remember is not a guard. The message names the
 * other instance and says what to do, since "refused" with no way forward
 * reads as a bug.
 */
export function assertWorkspaceOwnership(manifest: BlenderWorkspaceManifest, live: LiveOwnerInfo | null): void {
	if (!live) return;
	throw new Error(
		`This workspace is already open in another live pi instance, so opening it here would give two Blender windows one model.blend and let them overwrite each other.\n\n` +
			`  workspace: ${manifest.workspacePath}\n` +
			`  owned by:   pi instance ${live.instanceId} (pid ${live.pid}, claimed ${live.claimedAt})\n` +
			`  its UI:     ${live.bridgeDir}\n\n` +
			`Work on it in that session, or use a separate workspace for this one. If that instance has actually exited, ` +
			`re-run this call — a dead owner's claim is taken over automatically, so nothing needs cleaning up by hand.`,
	);
}
