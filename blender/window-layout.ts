import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { getBlenderTempDir } from "../config.js";
import { NoWatchWindowError, requestLiveBlenderWindowLayout } from "./bridge.js";
import type { WindowLayoutOptions, WindowLayoutResult } from "./types.js";
import { loadWorkspaceManifest } from "./workspace.js";

export type { WindowLayoutOptions, WindowLayoutResult };

function canonicalPath(target: string): string {
	const abs = resolve(target);
	try {
		return realpathSync(abs);
	} catch {
		try {
			return join(realpathSync(dirname(abs)), relative(dirname(abs), abs));
		} catch {
			return abs;
		}
	}
}

function isWithinRoots(target: string, roots: string[]): boolean {
	const resolvedTarget = canonicalPath(target);
	return roots.some((root) => {
		const rel = relative(canonicalPath(root), resolvedTarget);
		return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
	});
}

export async function blenderWindowLayout(options: WindowLayoutOptions = {}): Promise<WindowLayoutResult> {
	const cwd = options.cwd ?? process.cwd();
	let blendPath: string | undefined;
	let workspacePath: string | undefined;
	if (options.workspace) {
		try {
			const manifest = await loadWorkspaceManifest(cwd, options.workspace);
			blendPath = manifest.blendPath;
			workspacePath = manifest.workspacePath;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (!message.includes("Workspace manifest not found")) {
				throw error;
			}
			// Without a manifest, continue with unpinned live inspection
		}
	}

	const format = options.format ?? (options.screenshot || options.as_image ? "image" : "json");
	const screenshot = format === "image" || Boolean(options.screenshot || options.as_image);
	const as_json = options.as_json ?? !screenshot;

	let outputPath = options.output_path;
	if (outputPath) {
		const resolvedOut = resolve(cwd, outputPath);
		const allowedRoots = [cwd, getBlenderTempDir()];
		if (workspacePath) allowedRoots.push(workspacePath);
		if (!isWithinRoots(resolvedOut, allowedRoots)) {
			throw new Error(
				`Refusing to write screenshot outside allowed directories (${allowedRoots.join(", ")}): ${outputPath}`,
			);
		}
		outputPath = resolvedOut;
	} else if (screenshot) {
		outputPath = join(getBlenderTempDir(), "screenshots", `screenshot-${Date.now()}-${randomUUID().slice(0, 8)}.png`);
	}

	try {
		return await requestLiveBlenderWindowLayout({
			blendPath,
			format,
			screenshot,
			as_image: options.as_image,
			as_json,
			area_type: options.area_type,
			max_bytes: options.max_bytes,
			output_path: outputPath,
			signal: options.signal,
			timeoutMs: options.timeoutMs,
		});
	} catch (error) {
		if (error instanceof NoWatchWindowError) {
			return {
				ok: false,
				layout: null,
				areas: [],
				activeObject: null,
				selection: null,
				captured: false,
				reason: error.message,
			};
		}
		throw error;
	}
}
