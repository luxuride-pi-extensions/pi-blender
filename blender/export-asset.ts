/**
 * Export the workspace blend to an interchange format, headlessly.
 *
 * This is the boundary that makes the harness usable for anything downstream:
 * until now every result of a build was a .blend and a set of PNGs, and a .blend
 * is not an interchange format. The handler lives in the bridge so the export
 * runs the same way windowed and headless, and so it opens the blend itself --
 * headless there is no session holding the file open.
 */

import { buildExportGate, readBuildState, recordBuildStage } from "./build-state.js";
import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { requestBridge } from "./bridge.js";
import type { AssetExportOptions, AssetExportResult, ExportFormat, ExportValidation } from "./types.js";
import { loadWorkspaceManifest } from "./workspace.js";

/** Formats the handler dispatches to. Kept here so a bad value fails before a spawn. */
const EXPORT_FORMATS: ExportFormat[] = ["glb", "gltf", "obj", "stl"];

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
	const resolved = canonicalPath(target);
	return roots.some((root) => {
		const rel = relative(canonicalPath(root), resolved);
		return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
	});
}

export async function blenderExportAsset(options: AssetExportOptions): Promise<AssetExportResult> {
	const manifest = await loadWorkspaceManifest(options.cwd, options.workspace);
	const gate = buildExportGate(manifest, options.allowUnfinalized === true);
	if (gate) throw new Error(gate);
	const format = (options.format ?? "glb").toLowerCase() as ExportFormat;
	if (!EXPORT_FORMATS.includes(format)) {
		throw new Error(
			`Unsupported export format "${format}". Supported: ${EXPORT_FORMATS.join(", ")}. USD is deliberately not offered: no exporter is guaranteed present in a stock Blender build, and a format that fails on one machine is worse than one not offered.`,
		);
	}
	if (options.name !== undefined) {
		const trimmedName = options.name.trim();
		if (
			trimmedName.length === 0 ||
			trimmedName.includes("\0") ||
			trimmedName.includes("/") ||
			trimmedName.includes("\\") ||
			trimmedName === "." ||
			trimmedName === ".." ||
			trimmedName.includes("..") ||
			basename(trimmedName) !== trimmedName
		) {
			throw new Error(`Invalid export name "${options.name}". Use a plain filename without path separators or "..".`);
		}
	}
	let resolvedOutputDir: string | undefined;
	if (options.outputDir !== undefined) {
		resolvedOutputDir = resolve(options.cwd, options.outputDir);
		const allowedRoots = [resolve(options.cwd), resolve(manifest.workspacePath)];
		if (!isWithinRoots(resolvedOutputDir, allowedRoots)) {
			throw new Error(
				`Refusing to export outside allowed directories (${allowedRoots.join(", ")}): ${options.outputDir}`,
			);
		}
	}
	const expectedBaseDir = resolvedOutputDir ?? join(manifest.workspacePath, "exports");
	const expectedPath = options.name
		? join(expectedBaseDir, options.name.endsWith(`.${format}`) ? options.name : `${options.name}.${format}`)
		: undefined;
	const beforeStat = expectedPath && existsSync(expectedPath) ? statSync(expectedPath) : null;

	const result = await requestBridge<{
		format: string;
		exportPath: string;
		bytes: number;
		meshCount: number;
		blendPath: string | null;
		proceduralMaterials: string[];
		images: number;
		textures: number;
		texturesVerified: boolean | null;
		validation?: ExportValidation | null;
		warnings: string[];
	}>({
		payload: {
			type: "export",
			blendPath: manifest.blendPath,
			format,
			objects: options.objects,
			outputDir: resolvedOutputDir,
			name: options.name,
			animations: options.animations,
			validationProfile: options.validationProfile ?? (format === "obj" || format === "stl" ? "print" : "gltf"),
		},
		label: "export",
		timeoutMs: options.timeoutMs,
		signal: options.signal,
	});

	if (!existsSync(result.exportPath)) {
		throw new Error(
			`Blender reported the ${result.format} export at ${result.exportPath} but no file is there. The exporter returned success and wrote nothing, so nothing was exported.`,
		);
	}
	if (beforeStat && expectedPath && canonicalPath(result.exportPath) === canonicalPath(expectedPath)) {
		const afterStat = statSync(result.exportPath);
		if (
			afterStat.mtimeMs === beforeStat.mtimeMs &&
			afterStat.ctimeMs === beforeStat.ctimeMs &&
			afterStat.size === beforeStat.size
		) {
			throw new Error(
				`Export target ${result.exportPath} was not modified by Blender; refusing to return a stale pre-existing export.`,
			);
		}
	}

	const currentStage = readBuildState(manifest).stage;
	const shouldMarkExported =
		manifest.build &&
		currentStage !== "exported" &&
		(options.allowUnfinalized !== true || currentStage === "finalized");
	if (shouldMarkExported) {
		await recordBuildStage(manifest.manifestPath, "exported", options.name ?? result.exportPath, {
			actor: "blender-manager",
			signal: options.signal,
		});
	}

	return {
		workspacePath: manifest.workspacePath,
		exportPath: result.exportPath,
		format: result.format as ExportFormat,
		bytes: result.bytes,
		meshCount: result.meshCount,
		objects: options.objects,
		proceduralMaterials: result.proceduralMaterials,
		images: result.images,
		textures: result.textures,
		texturesVerified: result.texturesVerified,
		validation: result.validation,
		warnings: result.warnings,
	};
}