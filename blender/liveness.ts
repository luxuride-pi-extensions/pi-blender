/**
 * Heartbeat liveness, shared by the launch guard and the instance reaper.
 *
 * This lives apart from launch.ts because two callers need it and they need it
 * for DIFFERENT directories: the launcher asks "is the UI I am about to talk to
 * alive", and the reaper asks "is whatever is beating in someone else's bridge
 * dir alive". A version that closed over launch.ts's own bridge dir could only
 * ever answer the first question, and a reaper that accidentally checked its
 * OWN dir would delete a live neighbour.
 *
 * The heartbeat is a JSON file `{"pid": int, "at": epoch}` written by
 * live-bridge.py on every 0.5s poll. Two independent signals:
 *
 *   mtime  — proves "something touched this recently". Cheap, and the only
 *            signal available from a pre-pid bridge build.
 *   pid    — proves "and it is still running". Signal 0 checks existence and
 *            permission without delivering anything, so a live Blender is
 *            never disturbed.
 *
 * Neither alone is sufficient. mtime alone keeps reporting a UI alive for up to
 * 10s after a crash, and a file restored with its timestamps can look fresh
 * indefinitely. The pid alone cannot tell a starting Blender from a dead one,
 * because a starting Blender has not written its first heartbeat yet.
 */

import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { getBlenderBridgeDir } from "../config.js";

/**
 * How long a heartbeat may go unrefreshed before the UI counts as gone.
 *
 * Duplicated from launch.ts deliberately: launch.ts owns the launch timing
 * policy, this module owns the read side, and a reaper that used a different
 * staleness window than the launcher would classify the same dead dir as alive.
 */
export const HEARTBEAT_STALE_MS = 10_000;

/**
 * How long a just-spawned Blender gets to write its first heartbeat before the
 * launch is considered failed. A successful spawn is not proof of a UI: the
 * process can die during boot, or be killed by the OS, and the request will
 * then sit in the queue until its own timeout. On expiry the launch flag is
 * released so the next ensureLiveBridgeLaunched() retries instead of treating a
 * dead UI as "already launched" for the rest of the pi process.
 *
 * Defined HERE rather than in launch.ts, and that placement is forced by an
 * import cycle: blender/utils.ts imports resolveBlenderArgv from launch.ts, so
 * launch.ts cannot import from utils.ts, and the instance reaper needs this same
 * number to judge how long an unowned dir may sit before it is certainly
 * abandoned. A reaper reaching back into launch.ts would close the cycle from
 * the other side. One definition, two readers, no cycle.
 */
export const LIVE_BRIDGE_LAUNCH_WATCHDOG_MS = 120_000;

/** Whether the heartbeat file was touched within the staleness window. */
export function isHeartbeatFresh(bridgeDir: string = getBlenderBridgeDir()): boolean {
	try {
		const mtimeMs = statSync(join(bridgeDir, "heartbeat")).mtimeMs;
		return Date.now() - mtimeMs < HEARTBEAT_STALE_MS;
	} catch {
		return false;
	}
}

/**
 * Whether the pid in the heartbeat is still a live process.
 *
 * Deliberately one-way. `true` means "do not treat this as dead": an
 * unreadable, unparseable, or pid-less heartbeat falls back to mtime alone
 * rather than declaring a possibly-running UI dead. Only a CONFIRMED dead pid
 * returns false, and it returns false even when the mtime is perfectly fresh —
 * that is the crash-just-before-expiry case mtime cannot see.
 *
 * EPERM counts as alive: the process exists, it just belongs to another user,
 * which is exactly what a Blender launched outside this session looks like.
 */
export function isHeartbeatPidAlive(bridgeDir: string = getBlenderBridgeDir()): boolean {
	let pid: number;
	try {
		const raw = readFileSync(join(bridgeDir, "heartbeat"), "utf-8");
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return true;
		const candidate = (parsed as { pid?: unknown }).pid;
		// A heartbeat with no usable pid is the pre-pid format (an older
		// live-bridge.py, or the utime fallback).
		if (typeof candidate !== "number" || !Number.isInteger(candidate) || candidate <= 0) return true;
		pid = candidate;
	} catch {
		return true;
	}
	return pidIsRunning(pid);
}

/**
 * Whether a pid is still running, by signal probe rather than by mtime.
 *
 * EPERM counts as alive: the process exists, it just belongs to another user,
 * which is exactly what a Blender launched outside this session looks like.
 */
export function pidIsRunning(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/**
 * The pid recorded in a lock file, or null when the file carries no usable one.
 *
 * Null is not the same answer as a dead pid and must never be collapsed into
 * one: it means "this lock predates the pid field, so nobody can say anything
 * about the holder" -- a reader that treated it as dead would be guessing, and
 * a reader that treated it as alive would be guessing the other way.
 */
export function readLockHolderPid(lockPath: string): number | null {
	try {
		return parseLockHolderPid(readFileSync(lockPath, "utf-8"));
	} catch {
		return null;
	}
}

/**
 * The pid recorded in a lock file's CONTENTS, or null when they carry no
 * usable one.
 *
 * Split from readLockHolderPid because a reclaim has to hold two things about
 * the same instant: the pid it judged dead, and the bytes it read to judge it.
 * Re-reading the file to get the second one races the first -- the holder may
 * have released and a third waiter created a fresh lock in between, and the
 * caller would then have an identity and a verdict from two different files.
 * The raw form is also the identity a conditional reclaim compares against.
 */
export function parseLockHolderPid(raw: string): number | null {
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return null;
		const candidate = (parsed as { pid?: unknown }).pid;
		if (typeof candidate !== "number" || !Number.isInteger(candidate) || candidate <= 0) return null;
		return candidate;
	} catch {
		return null;
	}
}

/**
 * Whether a lock file's holder can be positively confirmed dead.
 *
 * Only ever true for a lock whose recorded pid is present and gone. A lock file
 * that cannot be read, or that carries no usable pid, answers false -- so a live
 * holder is never displaced by a parser that did not understand the file, and
 * the caller falls back to its age window for exactly that case.
 *
 * A pid recycled by an unrelated process answers "not dead" and the lock waits
 * out its stale window. That is the correct failure: the cost is a delay, and
 * the alternative is stealing a lock from a holder that is running.
 */
export function lockHolderIsDead(lockPath: string): boolean {
	const pid = readLockHolderPid(lockPath);
	return pid !== null && !pidIsRunning(pid);
}

/**
 * Which blend a bridge dir's UI currently has open, or undefined when the
 * heartbeat predates the field.
 *
 * The claim in the workspace manifest is not enough on its own: a pi process
 * can die and leave its Blender running and beating, and that live UI still owns
 * the blend it has open. Reading it here makes the ownership check a question
 * about the actual UI rather than about a file the dead process left behind.
 */
export function readHeartbeatBlendPath(bridgeDir: string = getBlenderBridgeDir()): string | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(join(bridgeDir, "heartbeat"), "utf-8"));
		if (typeof parsed !== "object" || parsed === null) return undefined;
		const value = (parsed as { blendPath?: unknown }).blendPath;
		return typeof value === "string" && value.length > 0 ? value : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Full liveness answer for a bridge dir: fresh AND backed by a live pid.
 *
 * When `onFresh` is supplied it runs on the fresh-but-unconfirmed path, which
 * is the one place a caller has cleanup to do (the launcher releases its launch
 * watchdog). It is a callback rather than a return flag so the launcher's
 * side effect stays with the launcher.
 */
export function isBridgeAlive(
	bridgeDir: string = getBlenderBridgeDir(),
	onFresh?: () => void,
): boolean {
	if (!isHeartbeatFresh(bridgeDir)) return false;
	if (!isHeartbeatPidAlive(bridgeDir)) return false;
	onFresh?.();
	return true;
}
