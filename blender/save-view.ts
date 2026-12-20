import { NoWatchWindowError, requestLiveBlenderCapture } from "./bridge.js";
import { getSceneInfoFromManifest } from "./scene-info.js";
import type { BlenderSavedView, SaveViewOptions, SaveViewResult } from "./types.js";
import { getStringRecordValue, nowIso } from "./utils.js";
import { loadWorkspaceManifest, updateManifest } from "./workspace.js";

const FORBIDDEN_VIEW_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export async function blenderSaveView(options: SaveViewOptions): Promise<SaveViewResult> {
	const name = options.name.trim();
	if (name.length === 0) {
		throw new Error("Saved view name must be a non-empty string.");
	}
	if (FORBIDDEN_VIEW_KEYS.has(name)) {
		throw new Error(`Invalid saved view name "${options.name}".`);
	}
	const manifest = await loadWorkspaceManifest(options.cwd, options.workspace);
	let cameraObjectName: string | null = null;
	let cameraSettingsName: string | null = null;

	if (options.source === "active-camera") {
		const captureCameraName = options.camera_name?.trim() || name;
		try {
			const captureResult = await requestLiveBlenderCapture({
				blendPath: manifest.blendPath,
				viewName: name,
				cameraObjectName: captureCameraName,
				signal: options.signal,
			});
			cameraObjectName = captureResult.cameraObjectName;
			cameraSettingsName = captureResult.cameraSettingsName;
		} catch (error) {
			if (!(error instanceof NoWatchWindowError)) throw error;
			return {
				workspacePath: manifest.workspacePath,
				manifestPath: manifest.manifestPath,
				savedView: null,
				reason: error.message,
			};
		}
	} else {
		const sceneInfo = await getSceneInfoFromManifest(options.cwd, manifest, {
			categories: ["cameras"],
			signal: options.signal,
		});
		for (const camera of sceneInfo.cameras) {
			const candidate = getStringRecordValue(camera, "name");
			if (candidate && candidate === options.source) {
				cameraObjectName = candidate;
				cameraSettingsName = getStringRecordValue(camera, "cameraSettingsName");
				break;
			}
		}
	}

	if (!cameraObjectName) {
		throw new Error(`Unable to resolve view source "${options.source}" to a camera in ${manifest.blendPath}`);
	}

	const savedView: BlenderSavedView = {
		name,
		cameraObjectName,
		cameraSettingsName: cameraSettingsName ?? undefined,
		source: options.source,
		savedAt: nowIso(),
	};
	await updateManifest(manifest.manifestPath, (current) => {
		current.savedViews[name] = savedView;
	});

	return {
		workspacePath: manifest.workspacePath,
		manifestPath: manifest.manifestPath,
		savedView,
	};
}
