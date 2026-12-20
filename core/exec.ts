/**
 * Stand-in for the pi-blender fork's `../core/exec.js`.
 * Same ExecResult shape as the original (stdout, stderr, code, killed),
 * but runs the command as an argv array (no shell) so flatpak wrapper
 * commands like "flatpak run --command=blender org.blender.Blender" work.
 */

import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

export interface ExecOptions {
	signal?: AbortSignal;
	timeout?: number;
	cwd?: string;
	maxBuffer?: number;
	/**
	 * Called with the child's pid as soon as it exists, before any output.
	 *
	 * The pid is knowable only here: it is minted by the spawn, and the
	 * promise resolves at exit. A caller that needs to record the process
	 * against something (a lease file, a registry) while the process is still
	 * running has no other hook for it.
	 */
	onSpawn?: (pid: number) => void;
}

export interface ExecResult {
	stdout: string;
	stderr: string;
	code: number;
	killed: boolean;
}

export async function execCommand(
	command: string,
	args: string[],
	cwd: string,
	options?: ExecOptions,
): Promise<ExecResult> {
	if (options?.signal?.aborted) {
		throw options.signal.reason instanceof Error ? options.signal.reason : new Error("Operation aborted.");
	}
	return await new Promise((resolvePromise) => {
		const proc = spawn(command, args, {
			cwd: options?.cwd ?? cwd,
			shell: false,
			stdio: ["ignore", "pipe", "pipe"],
		});

		const stdoutDecoder = new StringDecoder("utf8");
		const stderrDecoder = new StringDecoder("utf8");
		const maxBuffer =
			typeof options?.maxBuffer === "number" && Number.isFinite(options.maxBuffer) && options.maxBuffer > 0
				? options.maxBuffer
				: DEFAULT_MAX_BUFFER_BYTES;
		let stdout = "";
		let stderr = "";
		let stdoutBytes = 0;
		let stderrBytes = 0;
		let stdoutTruncated = false;
		let stderrTruncated = false;
		let killed = false;
		let spawnError: Error | undefined;
		let settled = false;
		let timeoutId: NodeJS.Timeout | undefined;
		let killTimer: NodeJS.Timeout | undefined;
		let abortListener: (() => void) | undefined;

		// Before any stream handling: a listener that registers the child can
		// run before the process has produced a byte, and a pid learned late
		// would leave the earliest part of the run unrecorded.
		if (options?.onSpawn && proc.pid !== undefined) options.onSpawn(proc.pid);

		const finish = () => {
			// `error` and `close` can both fire (a failed exec emits error, then
			// close); resolving twice is harmless for a Promise but used to
			// double-clear timers and re-report a settled result.
			if (settled) return;
			settled = true;
			if (timeoutId) clearTimeout(timeoutId);
			if (killTimer) clearTimeout(killTimer);
			if (abortListener && options?.signal) {
				options.signal.removeEventListener("abort", abortListener);
			}
			const stdoutTail = stdoutDecoder.end();
			if (stdoutTail && !stdoutTruncated) stdout += stdoutTail;
			const stderrTail = stderrDecoder.end();
			if (stderrTail && !stderrTruncated) stderr += stderrTail;
			// A process that never started has no exit code and was not killed, so
			// the old `?? (killed ? 1 : 0)` reported success for a spawn failure
			// (e.g. a bad BLENDER_PATH producing ENOENT) and callers checking
			// `code !== 0` saw a clean run. Report 127, the conventional
			// "command not found" status, and say so on stderr.
			let code: number;
			if (spawnError) {
				code = 127;
			} else if (proc.exitCode !== null) {
				code = proc.exitCode;
			} else {
				code = killed ? 1 : 0;
			}
			resolvePromise({ stdout, stderr, code, killed });
		};

		const killProcess = () => {
			if (killed) return;
			killed = true;
			try {
				proc.kill("SIGTERM");
			} catch {
				// Process may have already exited.
			}
			killTimer = setTimeout(() => {
				if (!settled && proc.exitCode === null && proc.signalCode === null) {
					try {
						proc.kill("SIGKILL");
					} catch {
						// Process already exited.
					}
				}
			}, 5_000);
			killTimer.unref();
		};

		if (typeof options?.timeout === "number" && Number.isFinite(options.timeout) && options.timeout > 0) {
			timeoutId = setTimeout(killProcess, Math.min(options.timeout, MAX_TIMER_MS));
		}

		if (options?.signal) {
			abortListener = () => killProcess();
			options.signal.addEventListener("abort", abortListener, { once: true });
		}

		proc.stdout.on("data", (chunk: Buffer) => {
			if (stdoutTruncated) return;
			if (stdoutBytes + chunk.length > maxBuffer) {
				const remaining = Math.max(0, maxBuffer - stdoutBytes);
				if (remaining > 0) stdout += stdoutDecoder.write(chunk.subarray(0, remaining));
				stdout += "\n...[stdout truncated]";
				stdoutBytes = maxBuffer;
				stdoutTruncated = true;
				return;
			}
			stdoutBytes += chunk.length;
			stdout += stdoutDecoder.write(chunk);
		});
		proc.stderr.on("data", (chunk: Buffer) => {
			if (stderrTruncated) return;
			if (stderrBytes + chunk.length > maxBuffer) {
				const remaining = Math.max(0, maxBuffer - stderrBytes);
				if (remaining > 0) stderr += stderrDecoder.write(chunk.subarray(0, remaining));
				stderr += "\n...[stderr truncated]";
				stderrBytes = maxBuffer;
				stderrTruncated = true;
				return;
			}
			stderrBytes += chunk.length;
			stderr += stderrDecoder.write(chunk);
		});
		proc.on("error", (error) => {
			spawnError = error;
			if (!stderrTruncated) stderr += `\n${error.message}`;
			finish();
		});
		proc.on("close", (code) => {
			// A null code with no spawn error means the process died on a signal
			// (killed here, or externally) rather than exiting normally.
			if (code === null) killed = true;
			finish();
		});
	});
}
