import { randomUUID } from "node:crypto";
import { copyFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { isLiveBridgeAlive } from "../launch.js";
import { acquireApplyLock, blenderBranchApply, blenderBranchRun } from "./branch.js";
import { copyBlendFile } from "./blend-storage.js";
import { collectModuleOwnership, isComparableStateDigest, previousModuleGeneration } from "./generations.js";
import { requestLiveBlenderExecutePython, requestLiveBlenderReloadBlend, requestLiveBlenderRender } from "./bridge.js";
import { DEFAULT_MODULE_TIMEOUT_SECONDS } from "./types.js";
import type {
	BlenderModuleRunRecord,
	BlenderWorkspaceManifest,
	ModuleRevertOptions,
	ModuleRevertResult,
	ModuleRunOptions,
	ModuleRunResult,
} from "./types.js";
import { fileExists, formatBlenderFailure, getSavedViewCameraObjectName, LIVE_BRIDGE_INIT_TIMEOUT_MS, nowIso } from "./utils.js";
import {
	buildModuleScriptPreamble,
	getModuleDir,
	getModuleRunCheckpointName,
	getModuleScriptPath,
	getRunDir,
	LEGACY_CHECKPOINT_FILE,
	MODULE_PREAMBLE_MARKER,
	MODULE_SCRIPT_FILE,
	normalizeModuleName,
	pruneOldModuleRuns,
	RENDER_FILE,
} from "./module-paths.js";
import { loadWorkspaceManifest, releaseReservedIteration, updateManifest } from "./workspace.js";

/**
 * Default module-render resolution.
 *
 * The bridge falls back to the scene's own settings when a request omits
 * `resolution` (blender/live-bridge.py), and a fresh blend carries Blender's
 * 1920x1080. That produced ~2.9x the pixels the guidance tells subagents to
 * render at, which matters because these renders are the critic's image
 * budget: base64 payloads persist in the transcript and are resent every
 * request, so 3.7MB per render versus 1.3MB is the difference between one
 * image and a provider rejection. The guidance value is applied HERE, at the
 * single place every module run funnels through, so it holds for the tool,
 * the module runner, and any future caller alike — a schema-level default
 * would only cover the model that remembered to pass it.
 */
const DEFAULT_MODULE_RENDER_RESOLUTION = { x: 1200, y: 900 } as const;

function getLatestRun(manifest: { moduleRuns?: BlenderModuleRunRecord[] }, moduleName: string): BlenderModuleRunRecord | undefined {
	return [...(manifest.moduleRuns ?? [])].reverse().find((run) => run.name === moduleName);
}

/**
 * Read the run records safely — an older manifest (version 2 without
 * moduleRuns) is valid and simply has no history yet.
 */
function getModuleRuns(manifest: { moduleRuns?: BlenderModuleRunRecord[] }): BlenderModuleRunRecord[] {
	return manifest.moduleRuns ?? [];
}

/**
 * Run a module, on the live session when there is one and headlessly when there
 * is not.
 *
 * THE FALLBACK IS NOT AN OPTIMIZATION, it is the common case. `/blender` no
 * longer opens a window, so a session that has not run `/blender-watch` has no
 * live session at all — and refusing to run modules there would leave the
 * extension unable to do its main job in its default state. The headless path
 * delegates to the branch machinery and then applies, which is the same work a
 * windowed run does (checkpoint, execute, save, render, record) against the one
 * file that is actually shared.
 *
 * The differences that remain are reported rather than hidden: the run happened
 * in a copy and was merged by an apply, which is visible in
 * `executionMode` and in the moduleRuns record's `viaBranchApply`.
 */
export async function blenderModuleRun(options: ModuleRunOptions): Promise<ModuleRunResult> {
	if (!isLiveBridgeAlive()) {
		return runModuleHeadless(options);
	}
	return runModuleInLiveBlender(options);
}

/**
 * The no-window path: branch, then apply, in one call.
 *
 * Reusing the branch pair rather than writing a second headless executor is
 * deliberate. A module run that has just authored against a copy and merged it
 * back IS a one-module branch apply; the code that decides what a run touched,
 * what the apply moves, and what makes revert possible already exists and is
 * tested for exactly this. A second executor would be a second answer to
 * "which objects does this module own", and the two would drift.
 */
async function runModuleHeadless(options: ModuleRunOptions): Promise<ModuleRunResult> {
	const moduleName = normalizeModuleName(options.moduleName);
	const branchResult = await blenderBranchRun({
		cwd: options.cwd,
		workspace: options.workspace,
		moduleName,
		render: options.render,
		view: options.view,
		resolution: options.resolution,
		samples: options.samples,
		timeoutSeconds: options.timeoutSeconds,
		signal: options.signal,
		cameraProfile: options.cameraProfile,
		frontAxis: options.frontAxis,
		cameraShots: options.cameraShots,
		frameSubject: options.frameSubject,
		cameraDistance: options.cameraDistance,
		reviewSheet: options.reviewSheet,
		direct: options.direct,
		forceRender: options.forceRender,
		forcePreflight: options.forcePreflight,
		referenceId: options.referenceId,
	});

	if (options.direct) {
		// The run saved model.blend in place, so there is nothing to merge and no
		// second Blender process. The branch runner recorded the companion run.
		return {
			workspacePath: branchResult.workspacePath,
			blendPath: branchResult.blendPath,
			module: branchResult.module,
			moduleDir: branchResult.moduleDir,
			scriptPath: branchResult.scriptPath,
			iteration: branchResult.iteration,
			checkpointPath: branchResult.checkpointPath,
			createdCheckpoint: true,
			stdout: branchResult.stdout.trim(),
			exitCode: branchResult.exitCode,
			renderOutputPath: branchResult.renderOutputPath,
			resolvedEngine: branchResult.resolvedEngine,
			renderError: branchResult.renderError,
			timings: branchResult.timings,
			changed: branchResult.changed,
			executionMode: "headless-direct",
			cameras: branchResult.cameras,
			cameraPlan: branchResult.cameraPlan,
			preflight: branchResult.preflight,
			preflightOverridden: branchResult.preflightOverridden,
			reviewSheet: branchResult.reviewSheet,
			reused: branchResult.reused,
			renderFacts: branchResult.renderFacts,
			warnings:
				branchResult.cameraPlan.warnings.length || branchResult.warnings?.length
					? [...branchResult.cameraPlan.warnings, ...(branchResult.warnings ?? [])]
					: undefined,
			reviewPacket: branchResult.reviewPacket,
			...(await compareWithPreviousDigest(options.cwd, options.workspace, moduleName, {
				iteration: branchResult.iteration,
				sequence: branchResult.sequence,
				stateDigest: branchResult.stateDigest,
			})),
		};
	}

	if (branchResult.blocked) {
		return {
			workspacePath: branchResult.workspacePath,
			blendPath: branchResult.blendPath,
			module: branchResult.module,
			moduleDir: branchResult.moduleDir,
			scriptPath: branchResult.scriptPath,
			iteration: branchResult.iteration,
			checkpointPath: branchResult.checkpointPath,
			createdCheckpoint: true,
			stdout: branchResult.stdout.trim(),
			exitCode: branchResult.exitCode,
			renderOutputPath: null,
			changed: false,
			preflight: branchResult.preflight,
			preflightOverridden: branchResult.preflightOverridden,
			blocked: true,
			executionMode: "headless-apply",
			cameras: branchResult.cameras,
			cameraPlan: branchResult.cameraPlan,
			reviewSheet: branchResult.reviewSheet,
			warnings: [
				`preflight blocked: ${branchResult.preflight?.blockers.join("; ") ?? "structural check failed"}; model.blend was not touched`,
				...branchResult.cameraPlan.warnings,
			],
		};
	}

	// A single staged branch cannot contest itself, so a conflict here would mean
	// the conflict rule is wrong rather than that the operator must choose. It is
	// still reported rather than applied blindly: a merge that silently skipped
	// would leave the caller believing model.blend has the module's work.
	const applyResult = await blenderBranchApply({
		cwd: options.cwd,
		workspace: options.workspace,
		modules: [moduleName],
		forcePreflight: options.forcePreflight === true,
		signal: options.signal,
	});
	const skipped = applyResult.skipped.filter((entry) => entry.module === moduleName);
	const unchanged = skipped.some((entry) => entry.reason === "unchanged");
	if (unchanged && branchResult.changed === false) {
		// Nothing to merge: the apply recognized the branch as byte-identical and
		// left model.blend alone. That is a successful run, not a failed merge.
		return {
			workspacePath: branchResult.workspacePath,
			blendPath: branchResult.blendPath,
			module: branchResult.module,
			moduleDir: branchResult.moduleDir,
			scriptPath: branchResult.scriptPath,
			iteration: branchResult.iteration,
			checkpointPath: branchResult.checkpointPath,
			createdCheckpoint: true,
			stdout: branchResult.stdout.trim(),
			exitCode: branchResult.exitCode,
			renderOutputPath: branchResult.renderOutputPath,
			resolvedEngine: branchResult.resolvedEngine,
			renderError: branchResult.renderError,
			changed: false,
			preflight: branchResult.preflight,
			preflightOverridden: branchResult.preflightOverridden,
			executionMode: "headless-apply",
			liveBlenderMessage: applyResult.liveBlenderMessage,
			cameras: branchResult.cameras,
			cameraPlan: branchResult.cameraPlan,
			reviewSheet: branchResult.reviewSheet,
			reused: branchResult.reused,
			renderFacts: branchResult.renderFacts,
			warnings: [
			"no fingerprint-visible change; model.blend was not rewritten",
			...branchResult.cameraPlan.warnings,
		],
			...(await compareWithPreviousDigest(options.cwd, options.workspace, moduleName, {
				iteration: branchResult.iteration,
				sequence: branchResult.sequence,
				stateDigest: branchResult.stateDigest,
			})),
		};
	}
	const blocking = skipped.filter((entry) => entry.reason !== "unchanged");
	const merged = applyResult.applied.some((entry) => entry.module === moduleName);
	if (blocking.length > 0 || applyResult.missing.includes(moduleName) || (!merged && branchResult.changed !== false)) {
		// A skip may carry its own reason (the apply refused a duplicate twin), and
		// a conflict carries the contested datablock instead. Reporting "its branch
		// blend went missing" over either sends the manager after the wrong thing.
		const cause =
			blocking[0]?.reason ??
			(blocking[0]?.conflicts
				.map((conflict) => `this run and ${conflict.modules.filter((name) => name !== moduleName).join(", ")} both touched object "${conflict.objectName}"`)
				.join("; ") || "its branch blend went missing");
		throw new Error(
			`Module "${moduleName}" ran headlessly but was NOT merged into model.blend: ${cause}. ` +
				`The work is intact in ${branchResult.branchPath}. Resolve that and re-run.`,
		);
	}

	return {
		workspacePath: branchResult.workspacePath,
		blendPath: branchResult.blendPath,
		module: branchResult.module,
		moduleDir: branchResult.moduleDir,
		scriptPath: branchResult.scriptPath,
		iteration: branchResult.iteration,
		checkpointPath: branchResult.checkpointPath,
		createdCheckpoint: true,
		stdout: branchResult.stdout.trim(),
		exitCode: branchResult.exitCode,
		renderOutputPath: branchResult.renderOutputPath,
		resolvedEngine: branchResult.resolvedEngine,
		renderError: branchResult.renderError,
		timings: branchResult.timings,
		changed: branchResult.changed,
		executionMode: "headless-apply",
		liveBlenderMessage: applyResult.liveBlenderMessage,
		cameras: branchResult.cameras,
		cameraPlan: branchResult.cameraPlan,
		preflight: branchResult.preflight,
		preflightOverridden: branchResult.preflightOverridden,
		reviewSheet: branchResult.reviewSheet,
		reused: branchResult.reused,
		renderFacts: branchResult.renderFacts,
		warnings:
			branchResult.cameraPlan.warnings.length || branchResult.warnings?.length
				? [...branchResult.cameraPlan.warnings, ...(branchResult.warnings ?? [])]
				: undefined,
		reviewPacket: branchResult.reviewPacket,
		...(await compareWithPreviousDigest(options.cwd, options.workspace, moduleName, {
			iteration: branchResult.iteration,
			sequence: branchResult.sequence,
			stateDigest: branchResult.stateDigest,
		})),
	};
}

/**
 * Compare this run's applied-state digest with the previous run of the same
 * module's.
 *
 * This is what makes "the loop is going in circles" a number instead of an
 * opinion. An iteration that rewrote the same datablocks byte for byte produced
 * a re-render identical to the last one, so a fresh critic on that picture has
 * nothing to find that the previous critic did not already have; the loop was
 * paying for a context and an image to re-read a verdict. The caller gets
 * `unchangedSinceLastRun` on the run result and can stop instead.
 *
 * Only a digest is compared, never a run count: two runs of an unchanged script
 * are expected to match, while two runs of a script being edited under a failing
 * iteration are not. Comparison is against the most recent PRIOR APPLIED
 * generation only, and it is skipped when either side lacks a comparable digest
 * (a pre-digest workspace, an empty subject, or a 32-hex MD5 legacy value)
 * rather than guessed.
 */
async function compareWithPreviousDigest(
	cwd: string,
	workspace: string,
	moduleName: string,
	result: { iteration: number; sequence: number; stateDigest?: string },
): Promise<{ stateDigest?: string; unchangedSinceLastRun?: boolean; comparedWithIteration?: number }> {
	if (!result.stateDigest) return {};
	const manifest = await loadWorkspaceManifest(cwd, workspace);
	const previous = previousModuleGeneration(manifest, moduleName, result.sequence);
	// No earlier digest means the comparison is simply unavailable, and saying
	// "unchanged" about a run nothing was compared against would be a false
	// all-clear on the one number the loop is about to trust.
	if (!previous || !isComparableStateDigest(previous.stateDigest)) {
		return { stateDigest: result.stateDigest };
	}
	return {
		stateDigest: result.stateDigest,
		comparedWithIteration: previous.iteration,
		unchangedSinceLastRun: previous.stateDigest === result.stateDigest,
	};
}

function liveCameraWarning(options: ModuleRunOptions): string[] | undefined {
	const declared = [
		options.cameraProfile ? "cameraProfile" : null,
		options.frontAxis ? "frontAxis" : null,
		options.cameraShots ? "cameraShots" : null,
		options.frameSubject ? "frameSubject" : null,
		options.cameraDistance !== undefined ? "cameraDistance" : null,
	].filter((name): name is string => name !== null);
	if (declared.length === 0) return undefined;
	// A live run keeps the session's camera: replacing it would silently move the
	// user's view and the branch harness is the only path that owns a framing
	// step. Saying so is better than returning a result with no cameraPlan.
	return [
		`${declared.join(", ")} ${declared.length === 1 ? "applies" : "apply"} to the headless path only; this live run used the session camera.`,
	];
}

async function runModuleInLiveBlender(options: ModuleRunOptions): Promise<ModuleRunResult> {
	const moduleName = normalizeModuleName(options.moduleName);

	const manifest = await loadWorkspaceManifest(options.cwd, options.workspace);
	// A live-built module must keep its digest subject when it later switches to
	// the headless path, so ownership is read from the manifest and written back
	// with the run, exactly as the branch runner does.
	const ownership = collectModuleOwnership(manifest, moduleName);
	const moduleDir = getModuleDir(manifest.workspacePath, moduleName);
	const scriptPath = getModuleScriptPath(manifest.workspacePath, moduleName);
	if (!(await fileExists(scriptPath))) {
		throw new Error(
			`Module script not found: ${scriptPath}. Write the module's bpy script there first (worker agent), then run it.`,
		);
	}

	await mkdir(moduleDir, { recursive: true });

	// Module scripts run against the same implicit contract as the root loop,
	// but nothing made that contract executable: WORKSPACE_PATH/BLEND_PATH did
	// not exist for module code. Inject a preamble into a run-local copy so the
	// worker's own traceback names the contract it broke. The module source
	// stays exactly what the worker wrote.
	const rawScript = await readFile(scriptPath, "utf-8");
	const hasPreamble = rawScript.includes(MODULE_PREAMBLE_MARKER);

	// Claim the iteration under the manifest lock, not from this snapshot:
	// a concurrent blender_execute_python (or a parallel pi session) would
	// otherwise compute the same N+1, and the two runs would share a
	// runs/NN directory and clobber each other's manifest fields.
	//
	// The claim is published immediately (an unclaimed N+1 could be handed out
	// twice while this run spends minutes inside Blender) and given back on
	// failure, so a failed run does not look like progress. A crash mid-run
	// leaves the number claimed — correct, since the iteration dir and the run
	// log for it do exist on disk.
	//
	// The claim MUST be assigned onto `current` — updateManifest persists the
	// mutated manifest, not the callback's return value. A callback that only
	// returned the number published nothing, so every run re-derived the same
	// N+1 and clobbered the previous run's runs/NN directory.
	//
	// `sequence` is the claimed iteration, not `max(moduleRuns) + 1`. The
	// history only ever records SUCCESSFUL runs, so two runs overlapping
	// inside Blender both computed max+1 from the same base and collided on
	// sequence 1 — and blender_module_revert decides what "later" means by
	// comparing sequences, so the guard against discarding another module's
	// work silently failed. The claimed iteration is unique by construction
	// (it is claimed under this lock) and orders runs exactly as the history
	// did. Existing records keep their recorded sequence, and because a legacy
	// sequence is always <= its iteration, the comparison stays monotonic
	// across the upgrade.
	const { iteration, sequence } = await updateManifest(
		manifest.manifestPath,
		(current) => {
			const claimedIteration = current.latestIteration + 1;
			current.latestIteration = claimedIteration;
			return { iteration: claimedIteration, sequence: claimedIteration };
		},
		{ signal: options.signal },
	);

	// Per-run checkpoint: this is the blend state immediately before THIS run,
	// and the only checkpoint this function writes. A rolling modules/<name>/pre.blend
	// used to be written too, doubling blend I/O every run while silently
	// drifting from any real checkpoint; it is now read-only, consulted only to
	// revert workspaces created before per-run checkpoints existed.
	const runDir = getRunDir(manifest.workspacePath, moduleName, iteration);
	await mkdir(runDir, { recursive: true });

	let effectiveScriptPath = scriptPath;
	if (!hasPreamble) {
		effectiveScriptPath = join(runDir, MODULE_SCRIPT_FILE);
		await writeFile(
			effectiveScriptPath,
			buildModuleScriptPreamble(manifest.workspacePath, manifest.blendPath, moduleName) + rawScript,
			"utf-8",
		);
	}

	const checkpointPath = join(runDir, getModuleRunCheckpointName(iteration));
	let iterationReleased = false;
	const releaseOnce = async () => {
		if (iterationReleased) return;
		iterationReleased = true;
		await releaseReservedIteration(manifest.manifestPath, iteration).catch(() => undefined);
	};
	const releaseApplyLock = await acquireApplyLock(manifest.manifestPath, { signal: options.signal }).catch(async (error) => {
		await releaseOnce();
		throw error;
	});
	let result: Awaited<ReturnType<typeof requestLiveBlenderExecutePython>>;
	try {
		await copyBlendFile(manifest.blendPath, checkpointPath);
		result = await requestLiveBlenderExecutePython({
			blendPath: manifest.blendPath,
			workspacePath: manifest.workspacePath,
			iterationPath: runDir,
			userScriptPath: effectiveScriptPath,
			saveBeforePath: undefined,
			saveAfter: true,
			ownedObjects: ownership.objects,
			ownedMaterials: ownership.materials,
			label: `module:${moduleName}`,
			timeoutMs: (options.timeoutSeconds ?? DEFAULT_MODULE_TIMEOUT_SECONDS) * 1000,
			signal: options.signal,
		});
	} catch (error) {
		await releaseApplyLock();
		await releaseOnce();
		throw error;
	}
	await releaseApplyLock();
	if (result.exitCode !== 0) {
		await releaseOnce();
		// Point at the script that actually ran (the preamble injection may
		// have used the run-local copy, not the module source file).
		throw new Error(
			formatBlenderFailure({
				streams: { stdout: result.stdout, stderr: result.stderr },
				subject: `Module "${moduleName}" script failed (exit ${result.exitCode}). The blend was not saved to the workspace, and this failed attempt was not recorded in moduleRuns (nothing to revert — model.blend still holds the pre-run state, backstopped by ${checkpointPath}).\nScript that ran: ${effectiveScriptPath}\nSource: ${scriptPath}`,
			}),
		);
	}

	let renderOutputPath: string | null = null;
	let viewLabel = options.view ?? "active-camera";
	const warnings = [...(liveCameraWarning(options) ?? [])];
	if (options.render) {
		let cameraName: string | undefined;
		const savedView =
			options.view && Object.hasOwn(manifest.savedViews, options.view)
				? manifest.savedViews[options.view]
				: undefined;
		if (savedView) {
			cameraName = getSavedViewCameraObjectName(savedView) ?? undefined;
		} else if (options.view && options.view !== "active-camera") {
			// Accept either a named camera object or a saved view; "active-camera"
			// keeps the UI's current camera, same as blender_render.
			cameraName = options.view;
		} else {
			viewLabel = "active-camera";
		}
		const renderPath = join(moduleDir, RENDER_FILE);
		try {
			const renderPayload = await requestLiveBlenderRender({
				blendPath: manifest.blendPath,
				cameraName,
				outputPath: renderPath,
				viewSource: "camera",
				// A live module render is the material-preview the tool promises.
				viewportShading: "material-preview",
				resolution: options.resolution ?? DEFAULT_MODULE_RENDER_RESOLUTION,
				samples: options.samples,
				signal: options.signal,
				timeoutMs: 360_000,
			});
			renderOutputPath = renderPayload.outputPath;
		} catch (error) {
			// Script already saved model.blend; record the landed run and report
			// the render failure rather than dropping the manifest record.
			warnings.push(
				`module script saved model.blend, but the live render failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	await pruneOldModuleRuns(manifest.workspacePath, moduleName, iteration);

	const stateDigest = result.stateDigest ?? undefined;
	// Publish success: iteration counter, run history, and render output all
	// land in one manifest write, applied to the state on disk (not this
	// snapshot) so a concurrent render or save-view is merged, not lost.
	await updateManifest(manifest.manifestPath, (current) => {
		applySuccessfulRun(
			current,
			{ moduleName, iteration, sequence, checkpointPath, exitCode: result.exitCode, ownedObjects: result.ownedObjects, ownedMaterials: result.ownedMaterials, stateDigest },
			renderOutputPath ? { path: renderOutputPath, view: viewLabel } : null,
		);
	});

	return {
		workspacePath: manifest.workspacePath,
		blendPath: manifest.blendPath,
		module: moduleName,
		moduleDir,
		scriptPath,
		iteration,
		checkpointPath,
		createdCheckpoint: true,
		stdout: result.stdout.trim(),
		exitCode: result.exitCode,
		renderOutputPath,
		changed: result.changed,
		executionMode: "live-session",
		warnings,
		...(await compareWithPreviousDigest(options.cwd, options.workspace, moduleName, {
			iteration,
			sequence,
			stateDigest,
		})),
	};
}

/**
 * Retire the history a revert made false.
 *
 * Both record kinds are generations: a live run and an applied branch run. A
 * revert removes their content from model.blend, so leaving them behind would
 * let the next digest comparison pick a state that is gone — and report the
 * reverted-away content as the current baseline. Staged branch records survive:
 * their work is still in a branch blend and can be applied after the revert.
 */
export function pruneRevertedGenerations(
	current: Pick<BlenderWorkspaceManifest, "moduleRuns" | "branchRuns">,
	target: { name: string; sequence?: number; iteration?: number } | undefined,
	discarded?: Array<{ name: string; sequence?: number; iteration: number }>,
): void {
	if (!target) return;
	// Records written before `sequence` existed use the iteration they claimed;
	// both counters only ever go up, so treating the missing field as its
	// iteration keeps the comparison the same instead of silently pruning or
	// silently ignoring the record.
	const sequence = (run: { sequence?: number; iteration: number }) => run.sequence ?? run.iteration;
	const targetSequence = target.sequence ?? target.iteration ?? Number.MAX_SAFE_INTEGER;
	const discardedKeys = new Set(
		(discarded ?? []).map((run) => `${run.name}#${sequence(run)}`),
	);
	current.moduleRuns = (current.moduleRuns ?? []).filter(
		(run) => sequence(run) < targetSequence && !discardedKeys.has(`${run.name}#${sequence(run)}`),
	);
	// Not scoped to the target module: the checkpoint is a whole-file restore,
	// so every module's applied generation at or after this point is gone, not
	// just the one being reverted.
	current.branchRuns = (current.branchRuns ?? []).filter(
		(run) =>
			run.status !== "applied" ||
			(sequence(run) < targetSequence && !discardedKeys.has(`${run.module}#${sequence(run)}`)),
	);
}

/**
 * Fold a successful module run into the manifest state on disk.
 *
 * Extracted from the run itself so the one rule that matters here is a rule
 * with a test, rather than a line buried in a function that cannot run without
 * a Blender UI to talk to.
 *
 * THE RULE: the iteration counter only ever goes up. It is claimed under the
 * manifest lock before the script runs, and the run can take minutes, so by the
 * time it succeeds the number on disk may already be higher — a later module
 * run, or an ad-hoc blender_execute_python, having claimed and finished in the
 * meantime. Publishing this run's own (older) number unconditionally walks the
 * counter back, and the damage is not a cosmetic one:
 *
 *   - the next run claims the same number again and writes into the SAME
 *     runs/NN directory, overwriting a completed run's script, log and
 *     checkpoint;
 *   - moduleRuns then holds two records with the same sequence, and
 *     blender_module_revert decides what "later" means by comparing sequences,
 *     so the guard that refuses to discard another module's work silently
 *     stops working.
 *
 * Reclaiming the number happened on the failure path, in
 * releaseReservedIteration, which only lowers it when no later run has claimed
 * a higher one.
 */
export function applySuccessfulRun(
	current: BlenderWorkspaceManifest,
	record: {
		moduleName: string;
		iteration: number;
		sequence: number;
		checkpointPath: string;
		exitCode: number;
		ownedObjects?: string[];
		ownedMaterials?: string[];
		stateDigest?: string;
		viaBranchApply?: string;
	},
	renderOutput?: { path: string; view: string } | null,
): void {
	current.latestIteration = Math.max(current.latestIteration, record.iteration);
	current.moduleRuns = [
		...(current.moduleRuns ?? []),
		{
			name: record.moduleName,
			iteration: record.iteration,
			checkpointPath: record.checkpointPath,
			at: nowIso(),
			sequence: record.sequence,
			exitCode: record.exitCode,
			status: "ok",
			viaBranchApply: record.viaBranchApply,
			ownedObjects: record.ownedObjects,
			ownedMaterials: record.ownedMaterials,
			stateDigest: record.stateDigest,
		},
	];
	if (renderOutput) {
		current.renderOutputs.push({
			path: renderOutput.path,
			view: renderOutput.view,
			iteration: record.iteration,
			createdAt: nowIso(),
			module: record.moduleName,
		});
	}
}

/**
 * Runs a revert would discard.
 *
 * A whole apply pass stamps every record it writes with one `at`, so two
 * siblings from that pass are equally late and either revert refuses. Sequence
 * orders runs from before that convention; it is not sufficient on its own,
 * because a sibling can claim a lower sequence and still land after the
 * checkpoint was taken.
 */
export function laterModuleRuns<
	T extends { name: string; iteration: number; sequence?: number; at: string; viaBranchApply?: string },
>(moduleRuns: T[], target: T | undefined, checkpointTakenAt: number, moduleName: string): T[] {
	const sequence = (run: { sequence?: number; iteration: number }) => run.sequence ?? run.iteration;
	const targetSequence = target ? sequence(target) : Number.MAX_SAFE_INTEGER;
	const targetAt = target ? Date.parse(target.at) : Number.NEGATIVE_INFINITY;
	return moduleRuns.filter(
		(run) =>
			run !== target &&
			(sequence(run) > targetSequence ||
				(run.name !== moduleName && run.viaBranchApply && target?.viaBranchApply && Math.abs(Date.parse(run.at) - targetAt) < 1_000) ||
				(run.name !== moduleName && Date.parse(run.at) > checkpointTakenAt)),
	);
}

export async function blenderModuleRevert(options: ModuleRevertOptions): Promise<ModuleRevertResult> {
	const moduleName = normalizeModuleName(options.moduleName);
	const manifest = await loadWorkspaceManifest(options.cwd, options.workspace);
	const moduleRuns = getModuleRuns(manifest);

	// Prefer the recorded history: it tells us exactly which blend state this
	// checkpoint represents and what would be silently discarded.
	const target = options.iteration !== undefined
		? moduleRuns.find((run) => run.name === moduleName && run.iteration === options.iteration)
		: getLatestRun(manifest, moduleName);
	const checkpointPath = target?.checkpointPath ?? join(getModuleDir(manifest.workspacePath, moduleName), LEGACY_CHECKPOINT_FILE);

	if (!(await fileExists(checkpointPath))) {
		// Distinct from "there is no such recorded run", because a caller who
		// asked for iteration N and gets this has been given no way to tell
		// that N was never run from N having been recorded and then lost. The
		// history is the only place that distinction is recorded at all.
		if (target) {
			throw new Error(
				`Recorded checkpoint for module "${moduleName}" iteration ${target.iteration} is missing at ${checkpointPath}. Nothing to revert.`,
			);
		}
		if (options.iteration !== undefined) {
			const known = moduleRuns.filter((run) => run.name === moduleName).map((run) => run.iteration);
			throw new Error(
				`No recorded run of module "${moduleName}" at iteration ${options.iteration}${
					known.length > 0
						? `. Recorded iterations: ${known.join(", ")}.`
						: ". That module has no recorded runs at all — its history is in moduleRuns, so an iteration was probably never claimed, or the manifest was restored from an older copy."
				} Nothing to revert.`,
			);
		}
		throw new Error(
			`No checkpoint for module "${moduleName}" at ${checkpointPath}. Nothing to revert.`,
		);
	}

	// Guard against the destructive case: reverting module A after module B ran
	// throws away B's work too, because they share one model.blend. Sequence
	// order alone is not enough: a sibling that claimed a LOWER sequence can
	// apply after this checkpoint was taken, so a run that landed after it is
	// "later" whatever number it claimed. A pre-`sequence` record still blocks:
	// `undefined > n` is false, which would let the revert discard it silently.
	const checkpointTakenAt = (await stat(checkpointPath)).mtimeMs;
	const laterRuns = laterModuleRuns(moduleRuns, target, checkpointTakenAt, moduleName);
	const discardedLaterRuns = laterRuns.map((run) => `${run.name} (iteration ${run.iteration})`);
	if (laterRuns.length > 0 && !options.force) {
		const names = [...new Set(laterRuns.map((run) => run.name))].join(", ");
		throw new Error(
			`Refusing to revert module "${moduleName}" iteration ${target?.iteration}: ${laterRuns.length} later module run(s) also modified model.blend (${names}). Reverting now would discard their work. Revert those modules first, or pass force: true to accept the loss.`,
		);
	}

	const releaseApplyLock = await acquireApplyLock(manifest.manifestPath, { signal: options.signal });
	try {
		const tmpBlend = join(dirname(manifest.blendPath), `.model.blend.${process.pid}.${randomUUID()}.tmp`);
		await copyFile(checkpointPath, tmpBlend);
		try {
			await rename(tmpBlend, manifest.blendPath);
		} catch (error) {
			await rm(tmpBlend, { force: true }).catch(() => undefined);
			throw error;
		}

		await updateManifest(manifest.manifestPath, (current) => {
			pruneRevertedGenerations(current, target, laterRuns);
		});
	} finally {
		await releaseApplyLock();
	}

	const warning = discardedLaterRuns.length > 0
		? `This revert also discarded ${discardedLaterRuns.length} later module run(s): ${discardedLaterRuns.join(", ")}.`
		: null;

	try {
		await requestLiveBlenderReloadBlend({
			blendPath: manifest.blendPath,
			signal: options.signal,
			// Same reasoning as workspace init: a short best-effort budget is
			// only right when a UI is already up. If Blender was closed between
			// the module run and this revert, let the bridge apply its own
			// cold-start budget instead of failing after 5 s.
			timeoutMs: isLiveBridgeAlive() ? LIVE_BRIDGE_INIT_TIMEOUT_MS : undefined,
		});
		return {
			workspacePath: manifest.workspacePath,
			blendPath: manifest.blendPath,
			module: moduleName,
			checkpointPath,
			revertedIteration: target?.iteration ?? 0,
			openedInLiveBlender: true,
			liveBlenderMessage: "Reverted model.blend to the module's pre-run checkpoint and reloaded it in the live Blender session.",
			discardedLaterRuns,
			warning,
		};
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			workspacePath: manifest.workspacePath,
			blendPath: manifest.blendPath,
			module: moduleName,
			checkpointPath,
			revertedIteration: target?.iteration ?? 0,
			openedInLiveBlender: false,
			liveBlenderMessage: `Reverted model.blend, but the live Blender session did not reload it automatically: ${message}`,
			discardedLaterRuns,
			warning,
		};
	}
}
