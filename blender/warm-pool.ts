import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { resolve as resolvePath } from "node:path";
import { join } from "node:path";
import { getBridgeAssetsDir } from "../config.js";

const RESPONSE_PREFIX = "__PI_WARM__";

interface WarmWorker {
	key: string;
	child: ChildProcessWithoutNullStreams;
	pending: {
		id: string;
		resolve: (result: WarmJobResult) => void;
		reject: (error: Error) => void;
		timer: NodeJS.Timeout;
		output: string;
	} | null;
	buffer: string;
	jobs: number;
}

export interface WarmJobResult {
	code: number;
	stdout: string;
	stderr: string;
	pid: number;
	reused: boolean;
}

export interface WarmJobOptions {
	command: string;
	args: string[];
	cwd: string;
	scriptPath: string;
	payload: Record<string, unknown>;
	scriptArgs?: string[];
	blendPath?: string;
	timeoutMs?: number;
	signal?: AbortSignal;
	onSpawn?: (pid: number) => void;
}

let idle: WarmWorker[] = [];
const live = new Set<WarmWorker>();
let spawned = 0;
let reused = 0;

export function warmPoolEnabled(): boolean {
	return /^(1|true|yes)$/i.test(process.env.PI_BLENDER_WARM_POOL ?? "");
}

export function warmPoolStats(): { spawned: number; reused: number; idle: number; live: number } {
	return { spawned, reused, idle: idle.length, live: live.size };
}

export function resetWarmPoolForTests(): void {
	for (const worker of live) worker.child.kill("SIGKILL");
	idle = [];
	live.clear();
	spawned = 0;
	reused = 0;
}

type UnrefableStream = { _handle?: { ref?: () => void; unref?: () => void } };

function setReferenced(worker: WarmWorker, referenced: boolean): void {
	const method = referenced ? "ref" : "unref";
	if (referenced) worker.child.ref();
	else worker.child.unref();
	for (const stream of [worker.child.stdin, worker.child.stdout, worker.child.stderr]) {
		// SAFETY: Node's child stdio are Socket instances at runtime; the public
		// ChildProcess type exposes only Readable/Writable, whose handles cannot
		// be ref/unref'd. Without this the idle worker keeps Node alive forever.
		(stream as unknown as UnrefableStream)._handle?.[method]?.();
	}
}

function workerLimit(): number {
	const configured = Number(process.env.PI_BLENDER_WARM_JOBS ?? 25);
	return Number.isFinite(configured) && configured > 0 ? Math.floor(configured) : 25;
}

function workerKey(command: string, args: string[]): string {
	return `${command}\0${args.join("\0")}`;
}

function spawnWorker(
	command: string,
	args: string[],
	cwd: string,
	onSpawn?: (pid: number) => void,
): WarmWorker {
	const driver = join(getBridgeAssetsDir(), "warm_worker.py");
	const child = spawn(command, [...args, "--background", "--factory-startup", "--python", driver], {
		cwd,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const worker: WarmWorker = { key: workerKey(command, args), child, pending: null, buffer: "", jobs: 0 };
	child.stdout.setEncoding("utf-8");
	child.stderr.setEncoding("utf-8");
	child.stdout.on("data", (chunk: string) => {
		worker.buffer += chunk;
		const lines = worker.buffer.split("\n");
		worker.buffer = lines.pop() ?? "";
		for (const line of lines) {
			const prefixIndex = line.indexOf(RESPONSE_PREFIX);
			if (prefixIndex === -1 || !worker.pending) continue;
			const pending = worker.pending;
			let response: {
				id?: string;
				code: number;
				stdout: string;
				stderr: string;
				pid: number;
			};
			try {
				response = JSON.parse(line.slice(prefixIndex + RESPONSE_PREFIX.length)) as typeof response;
			} catch (error) {
				worker.pending = null;
				clearTimeout(pending.timer);
				pending.reject(error instanceof Error ? error : new Error(String(error)));
				continue;
			}
			if (response.id !== undefined && response.id !== pending.id) continue;
			worker.pending = null;
			clearTimeout(pending.timer);
			worker.jobs += 1;
			pending.resolve({
				code: response.code,
				stdout: response.stdout,
				stderr: `${response.stderr}${pending.output}`.trim(),
				pid: response.pid,
				reused: worker.jobs > 1,
			});
		}
	});
	child.stderr.on("data", (chunk: string) => {
		if (worker.pending) worker.pending.output += chunk;
	});
	const dropWorker = () => {
		live.delete(worker);
		idle = idle.filter((entry) => entry !== worker);
	};
	// Death between idle.pop() and the write is a supported case; without these
	// listeners Node raises an unhandled 'error' and the caller's promise never
	// settles.
	const failPending = (error: Error) => {
		const pending = worker.pending;
		if (!pending) return;
		worker.pending = null;
		clearTimeout(pending.timer);
		pending.reject(error);
	};
	child.stdin.on("error", (error) => failPending(error instanceof Error ? error : new Error(String(error))));
	child.on("error", (error) => {
		dropWorker();
		failPending(error);
	});
	child.on("close", (code, signal) => {
		dropWorker();
		if (worker.pending) {
			const pending = worker.pending;
			worker.pending = null;
			clearTimeout(pending.timer);
			pending.reject(
				new Error(
					`Blender warm worker exited before answering (code ${code ?? "null"}, signal ${signal ?? "none"}).${pending.output.trim() ? `\n${pending.output.trim()}` : ""}`,
				),
			);
		}
	});
	child.on("exit", (code, signal) => {
		dropWorker();
		if (worker.pending) {
			const pending = worker.pending;
			worker.pending = null;
			clearTimeout(pending.timer);
			pending.reject(
				new Error(
					`Blender warm worker exited before answering (code ${code ?? "null"}, signal ${signal ?? "none"}).${pending.output.trim() ? `\n${pending.output.trim()}` : ""}`,
				),
			);
		}
	});
	spawned += 1;
	live.add(worker);
	setReferenced(worker, false);
	if (child.pid) onSpawn?.(child.pid);
	return worker;
}

async function acquire(
	command: string,
	args: string[],
	cwd: string,
	onSpawn?: (pid: number) => void,
): Promise<WarmWorker> {
	cwd = resolvePath(cwd);
	const key = workerKey(command, args);
	for (let i = idle.length - 1; i >= 0; i -= 1) {
		const candidate = idle[i];
		if (candidate && candidate.key === key) {
			idle.splice(i, 1);
			reused += 1;
			if (candidate.child.pid) onSpawn?.(candidate.child.pid);
			return candidate;
		}
	}
	return spawnWorker(command, args, cwd, onSpawn);
}

function release(worker: WarmWorker, healthy: boolean): void {
	if (!healthy || worker.jobs >= workerLimit()) {
		worker.child.kill("SIGTERM");
		setTimeout(() => worker.child.kill("SIGKILL"), 2_000).unref();
		return;
	}
	idle.push(worker);
}

export async function runWarmJob(options: WarmJobOptions): Promise<WarmJobResult> {
	if (options.signal?.aborted) {
		throw options.signal.reason instanceof Error
			? options.signal.reason
			: new Error("Blender warm job aborted.");
	}
	const worker = await acquire(options.command, options.args, options.cwd, options.onSpawn);
	const id = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
	const timeoutMs = options.timeoutMs ?? 300_000;
	const request = {
		id,
		script: options.scriptPath,
		payload: options.payload,
		scriptArgs: options.scriptArgs ?? [],
		blendPath: options.blendPath ?? null,
		cwd: resolvePath(options.cwd),
	};
	return new Promise<WarmJobResult>((resolve, reject) => {
		let settled = false;
		let timer: NodeJS.Timeout | undefined;
		const cleanup = (healthy: boolean) => {
			if (settled) return;
			settled = true;
			if (timer) clearTimeout(timer);
			options.signal?.removeEventListener("abort", onAbort);
			setReferenced(worker, false);
			release(worker, healthy);
		};
		const onAbort = () => {
			if (settled) return;
			worker.pending = null;
			cleanup(false);
			try {
				worker.child.kill("SIGKILL");
			} catch {
				// Already exited.
			}
			reject(new Error("Blender warm job aborted."));
		};
		timer = setTimeout(() => {
			if (settled) return;
			worker.pending = null;
			cleanup(false);
			try {
				worker.child.kill("SIGKILL");
			} catch {
				// Already exited.
			}
			reject(new Error(`Blender warm job timed out after ${timeoutMs} ms.`));
		}, timeoutMs);
		timer.unref();
		worker.pending = {
			id,
			resolve: (result) => {
				cleanup(result.code === 0);
				resolve(result);
			},
			reject: (error) => {
				cleanup(false);
				reject(error);
			},
			timer,
			output: "",
		};
		options.signal?.addEventListener("abort", onAbort, { once: true });
		setReferenced(worker, true);
		worker.child.stdin.write(`${JSON.stringify(request)}\n`);
	});
}
