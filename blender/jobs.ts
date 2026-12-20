import { randomUUID } from "node:crypto";
import { mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getBlenderBridgeDir } from "../config.js";

export type DeferredJobState = "running" | "completed" | "failed" | "cancelled";

export interface DeferredJobRecord {
	id: string;
	type: string;
	state: DeferredJobState;
	createdAt: string;
	updatedAt: string;
	result?: unknown;
	error?: string;
	/** Why a cancelled job was cancelled, kept alongside its final state. */
	cancelReason?: string;
	metadata?: Record<string, unknown>;
}

export interface DeferredJobHandle {
	jobId: string;
	state: DeferredJobState;
}

export function getJobsDir(): string {
	return join(getBlenderBridgeDir(), "jobs");
}

const jobUpdateLocks = new Map<string, Promise<unknown>>();

function withJobLock<T>(id: string, fn: () => Promise<T>): Promise<T> {
	const previous = jobUpdateLocks.get(id) ?? Promise.resolve();
	const next = previous.catch(() => undefined).then(fn);
	jobUpdateLocks.set(id, next);
	return next.finally(() => {
		if (jobUpdateLocks.get(id) === next) jobUpdateLocks.delete(id);
	});
}

async function writeJsonAtomic(filePath: string, value: unknown): Promise<void> {
	const tmp = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
	await writeFile(tmp, JSON.stringify(value, null, 2), "utf-8");
	try {
		await rename(tmp, filePath);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => undefined);
		throw error;
	}
}

export async function createJob(
	type: string,
	metadata?: Record<string, unknown>,
): Promise<DeferredJobRecord> {
	const jobsDir = getJobsDir();
	await mkdir(jobsDir, { recursive: true });
	const id = randomUUID();
	const now = new Date().toISOString();
	const record: DeferredJobRecord = {
		id,
		type,
		state: "running",
		createdAt: now,
		updatedAt: now,
		metadata,
	};
	const filePath = join(jobsDir, `${id}.json`);
	await writeJsonAtomic(filePath, record);
	return record;
}

export async function updateJob(
	id: string,
	updates: Partial<DeferredJobRecord>,
): Promise<DeferredJobRecord> {
	if (!isJobId(id)) {
		throw new Error(`Refusing to update job "${id}": not a job id.`);
	}
	return withJobLock(id, async () => {
		const jobsDir = getJobsDir();
		const filePath = join(jobsDir, `${id}.json`);
		const raw = await readFile(filePath, "utf-8");
		const current = JSON.parse(raw) as DeferredJobRecord;
		const updated: DeferredJobRecord = {
			...current,
			...updates,
			updatedAt: new Date().toISOString(),
		};
		await writeJsonAtomic(filePath, updated);
		return updated;
	});
}

/**
 * Whether a job id is one this module could have minted.
 *
 * `id` reaches here from a model-supplied `jobId` parameter, and it is
 * interpolated into a path. Unvalidated, `"../../../.ssh/id_ed25519"` resolves
 * outside the jobs directory: `join()` normalizes the segments, so the read
 * lands on any `<that path>.json` the process can reach. Jobs are created by
 * `randomUUID()`, so the only legitimate shape is a UUID.
 */
function isJobId(id: string): boolean {
	return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id);
}

export async function getJob(id: string): Promise<DeferredJobRecord | null> {
	if (!isJobId(id)) return null;
	const jobsDir = getJobsDir();
	const filePath = join(jobsDir, `${id}.json`);
	try {
		const raw = await readFile(filePath, "utf-8");
		return JSON.parse(raw);
	} catch {
		return null;
	}
}

export async function listJobs(): Promise<DeferredJobRecord[]> {
	const jobsDir = getJobsDir();
	try {
		const entries = await readdir(jobsDir);
		const records: DeferredJobRecord[] = [];
		for (const file of entries) {
			if (!file.endsWith(".json")) continue;
			try {
				const raw = await readFile(join(jobsDir, file), "utf-8");
				const parsed = JSON.parse(raw) as Partial<DeferredJobRecord>;
				if (
					typeof parsed?.id === "string" &&
					typeof parsed.state === "string" &&
					typeof parsed.createdAt === "string"
				) {
					records.push(parsed as DeferredJobRecord);
				}
			} catch {
				// Ignore corrupt or concurrent writes
			}
		}
		records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
		return records;
	} catch {
		return [];
	}
}

/** Abort handles for jobs this process dispatched; a job from an earlier process has none. */
const inFlight = new Map<string, AbortController>();

/**
 * Mark a running job cancelled and abort its worker.
 *
 * The state is written before the abort so the worker's rejection cannot land
 * as "failed" on a job the user just cancelled. A worker that had already
 * finished goes through `finishJob`, which leaves a cancelled record alone.
 */
export async function cancelJob(
	id: string,
	reason = "cancelled by request",
): Promise<DeferredJobRecord> {
	if (!isJobId(id)) {
		throw new Error(`Job "${id}" not found in job registry.`);
	}
	const result = await withJobLock(id, async () => {
		const filePath = join(getJobsDir(), `${id}.json`);
		let job: DeferredJobRecord;
		try {
			job = JSON.parse(await readFile(filePath, "utf-8")) as DeferredJobRecord;
		} catch {
			throw new Error(`Job "${id}" not found in job registry.`);
		}
		if (job.state === "cancelled") return job;
		if (job.state !== "running") {
			throw new Error(`Job "${id}" is already ${job.state}.`);
		}
		const updated: DeferredJobRecord = {
			...job,
			state: "cancelled",
			cancelReason: reason,
			updatedAt: new Date().toISOString(),
		};
		await writeJsonAtomic(filePath, updated);
		return updated;
	});
	inFlight.get(id)?.abort(new Error(reason));
	inFlight.delete(id);
	return result;
}

async function finishJob(id: string, updates: Partial<DeferredJobRecord>): Promise<void> {
	if (!isJobId(id)) return;
	await withJobLock(id, async () => {
		const filePath = join(getJobsDir(), `${id}.json`);
		let current: DeferredJobRecord;
		try {
			current = JSON.parse(await readFile(filePath, "utf-8")) as DeferredJobRecord;
		} catch {
			return;
		}
		// A cancelled job is a decision, not a missing update: its worker may
		// finish a fraction of a second later while the process is dying.
		if (current.state === "cancelled") return;
		const updated: DeferredJobRecord = {
			...current,
			...updates,
			updatedAt: new Date().toISOString(),
		};
		await writeJsonAtomic(filePath, updated);
	});
}

export async function listInFlightJobs(): Promise<DeferredJobRecord[]> {
	const all = await listJobs();
	return all.filter((job) => job.state === "running");
}

export function dispatchDeferredJob<T>(
	type: string,
	worker: (signal: AbortSignal) => Promise<T>,
	metadata?: Record<string, unknown>,
): Promise<DeferredJobHandle> {
	return createJob(type, metadata).then((job) => {
		const controller = new AbortController();
		inFlight.set(job.id, controller);
		Promise.resolve()
			.then(() => worker(controller.signal))
			.then(async (result) => {
				try {
					await finishJob(job.id, { state: "completed", result });
				} catch {
					// Never crash the host on late job-record persistence errors.
				}
			})
			.catch(async (error) => {
				try {
					await finishJob(job.id, {
						state: "failed",
						error: error instanceof Error ? error.message : String(error),
					});
				} catch {
					// Never crash the host on late job-record persistence errors.
				}
			})
			.finally(() => {
				inFlight.delete(job.id);
			});

		return {
			jobId: job.id,
			state: "running",
		};
	});
}

export async function blenderJobStatus(options: { jobId: string }): Promise<DeferredJobRecord> {
	const job = await getJob(options.jobId);
	if (!job) {
		throw new Error(`Job "${options.jobId}" not found in job registry.`);
	}
	return job;
}
