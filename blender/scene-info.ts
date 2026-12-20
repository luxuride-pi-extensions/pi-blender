import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { getBridgeAssetsDir } from "../config.js";
import { blenderObjectDetail } from "./object-detail.js";
import type { SceneInfoOptions, SceneInfoResult, SceneInfoSelection, UsageGuessResult } from "./types.js";
import { blenderUsageGuess } from "./usage-guess.js";
import { runBlenderJson } from "./utils.js";
import { getIterationPaths, loadWorkspaceManifest } from "./workspace.js";

function resolveSceneInfoSelection(options: SceneInfoOptions): SceneInfoSelection {
	const categories = options.categories;
	if (categories && categories.length > 0) {
		const selected = new Set(categories);
		return {
			includeObjects: selected.has("objects"),
			includeCollections: selected.has("collections"),
			includeMaterials: selected.has("materials"),
			includeCameras: selected.has("cameras"),
			includeCameraSettings: selected.has("cameraSettings"),
			includeLights: selected.has("lights"),
			includeViews: selected.has("views"),
			includeRenderSettings: selected.has("renderSettings"),
			includeUv: selected.has("uv"),
			includeArmatures: selected.has("armatures"),
			includeTextures: selected.has("textures"),
			includePaintSettings: selected.has("paintSettings"),
			includeObjectDetail: selected.has("object_detail"),
			includeMissingFiles: selected.has("missingFiles"),
			includeLinkedLibraries: selected.has("linkedLibraries"),
			includeSceneStats: selected.has("scene_stats"),
			includeUsageGuess: selected.has("usage_guess") || selected.has("usageGuess"),
		};
	}

	// Full payload by default; the new paint/UV/rig/health sections stay opt-in to
	// keep the plain default response compact.
	return {
		includeObjects: true,
		includeCollections: true,
		includeMaterials: true,
		includeCameras: true,
		includeCameraSettings: true,
		includeLights: true,
		includeViews: true,
		includeRenderSettings: true,
		includeUv: false,
		includeArmatures: false,
		includeTextures: false,
		includePaintSettings: false,
		includeObjectDetail: false,
		includeMissingFiles: false,
		includeLinkedLibraries: false,
		includeSceneStats: false,
		includeUsageGuess: false,
	};
}

function buildSceneInfoScript(): string {
	return `
import bpy
import json
import os
import sys

payload = json.loads(sys.argv[sys.argv.index("--") + 1])

_assets_dir = payload.get("assetsDir")
if _assets_dir and _assets_dir not in sys.path:
    sys.path.insert(0, _assets_dir)

# Deliberately NOT wrapped in try/except ImportError. scene_info ships alongside
# this file, so an ImportError means the extension is broken or assetsDir is
# wrong -- not that the feature is unavailable. Substituting None here made every
# caller below report totalCount: 0, i.e. "this blend file is healthy", which is
# the single worst answer a health probe can give: it is indistinguishable from a
# file with no missing references. Let the traceback reach the caller instead.
from scene_info import extract_missing_files, extract_linked_libraries
from shading import material_summary

def maybe_vector(value):
    if value is None:
        return None
    return [float(component) for component in value]

scene = bpy.context.scene

result = {
    "activeCameraName": scene.camera.name if scene.camera else None,
    "objects": [],
    "collections": [],
    "materials": [],
    "cameras": [],
    "cameraSettings": [],
    "lights": [],
    "renderSettings": None,
    "units": None,
    "uv": [],
    "armatures": [],
    "textures": [],
    "paintSettings": None,
    "missingFiles": None,
    "linkedLibraries": None,
    "scene_stats": None,
    "sceneStats": None,
}

if payload.get("includeUv", False):
    for obj in bpy.data.objects:
        if obj.type != "MESH" or obj.data is None:
            continue
        layers = []
        for uv in obj.data.uv_layers:
            layers.append({
                "name": uv.name,
                "active": bool(uv.active),
                "sync": bool(getattr(uv, "use_sync", False)),
                "hasData": bool(uv.data),
            })
        if layers:
            result["uv"].append({
                "objectName": obj.name,
                "layers": layers,
                "vertexGroups": [vg.name for vg in obj.vertex_groups],
                "colorAttributes": [
                    {"name": ca.name, "domain": getattr(ca, "domain", None)}
                    for ca in obj.data.color_attributes
                ],
            })

if payload.get("includeArmatures", False):
    for obj in bpy.data.objects:
        if obj.type != "ARMATURE" or obj.data is None:
            continue
        armature = obj.data
        bones = []
        for bone in armature.bones:
            bones.append({
                "name": bone.name,
                "parentName": bone.parent.name if bone.parent else None,
                "head": [float(v) for v in bone.head_local],
                "tail": [float(v) for v in bone.tail_local],
                "useDeform": bool(bone.use_deform),
            })
        result["armatures"].append({
            "objectName": obj.name,
            "boneCount": len(armature.bones),
            "bones": bones,
        })

if payload.get("includeTextures", False):
    for mat in bpy.data.materials:
        if not mat.use_nodes or mat.node_tree is None:
            continue
        for node in mat.node_tree.nodes:
            if node.type != "TEX_IMAGE":
                continue
            img = node.image
            if img is None:
                continue
            result["textures"].append({
                "materialName": mat.name,
                "nodeName": node.name,
                "imageName": img.name,
                "filePath": img.filepath or None,
                "width": int(img.size[0]) if img.size[0] > 0 else None,
                "height": int(img.size[1]) if img.size[1] > 0 else None,
                "resolution": (
                    [int(img.size[0]), int(img.size[1])]
                    if img.size[0] > 0 and img.size[1] > 0
                    else None
                ),
                "colorSpace": img.colorspace_settings.name,
                "packed": img.packed_file is not None,
                "hasData": bool(img.pixels) and int(img.size[0]) > 0 and int(img.size[1]) > 0,
            })

if payload.get("includePaintSettings", False):
    active_obj = bpy.context.view_layer.objects.active
    paint = None
    if active_obj is not None:
        mat = active_obj.active_material if hasattr(active_obj, "active_material") else None
        paint = {
            "objectName": active_obj.name,
            "objectType": active_obj.type,
            "mode": bpy.context.mode if hasattr(bpy.context, "mode") else None,
            "activeMaterial": mat.name if mat else None,
            "imageTextureNodes": [],
        }
        if mat is not None and mat.use_nodes and mat.node_tree is not None:
            for node in mat.node_tree.nodes:
                if node.type == "TEX_IMAGE" and node.image is not None:
                    paint["imageTextureNodes"].append(node.name)
        # vertex color layers on active mesh
        if active_obj.type == "MESH" and active_obj.data is not None:
            paint["colorAttributes"] = [
                {"name": ca.name, "domain": getattr(ca, "domain", None)}
                for ca in active_obj.data.color_attributes
            ]
    result["paintSettings"] = paint

if payload.get("includeObjects", True):
    for obj in bpy.data.objects:
        result["objects"].append({
            "name": obj.name,
            "type": obj.type,
            "location": maybe_vector(obj.location),
            "rotationEuler": maybe_vector(obj.rotation_euler),
            "scale": maybe_vector(obj.scale),
            "materialSlots": [slot.material.name for slot in obj.material_slots if slot.material],
        })

if payload.get("includeCollections", True):
    for collection in bpy.data.collections:
        result["collections"].append({
            "name": collection.name,
            "objectNames": [obj.name for obj in collection.objects],
        })

if payload.get("includeMaterials", True):
    for material in bpy.data.materials:
        result["materials"].append(material_summary(material))

if payload.get("includeCameras", True):
    for obj in bpy.data.objects:
        if obj.type != "CAMERA":
            continue
        result["cameras"].append({
            "name": obj.name,
            "cameraSettingsName": obj.data.name if obj.data else None,
            "location": maybe_vector(obj.location),
            "rotationEuler": maybe_vector(obj.rotation_euler),
            "scale": maybe_vector(obj.scale),
            "isSceneCamera": bool(scene.camera and scene.camera.name == obj.name),
        })

if payload.get("includeCameraSettings", True):
    for camera in bpy.data.cameras:
        result["cameraSettings"].append({
            "name": camera.name,
            "type": camera.type,
            "lens": float(camera.lens),
            "sensorWidth": float(camera.sensor_width),
            "sensorHeight": float(camera.sensor_height),
            "clipStart": float(camera.clip_start),
            "clipEnd": float(camera.clip_end),
            "orthoScale": float(getattr(camera, "ortho_scale", 0.0)),
        })

if payload.get("includeLights", True):
    for obj in bpy.data.objects:
        if obj.type != "LIGHT" or obj.data is None:
            continue
        light = obj.data
        result["lights"].append({
            "name": obj.name,
            "dataName": light.name,
            "type": light.type,
            "energy": float(light.energy),
            "color": [float(channel) for channel in light.color],
            "location": maybe_vector(obj.location),
            "size": float(getattr(light, "size", 0.0)),
            "shape": str(getattr(light, "shape", "")),
            "angle": float(getattr(light, "angle", 0.0)),
        })

if payload.get("includeUnits", True):
    unit_settings = scene.unit_settings
    scale_length = float(unit_settings.scale_length)
    result["units"] = {
        "system": str(unit_settings.system),
        "scaleLength": scale_length,
        "lengthUnit": str(unit_settings.length_unit),
        "massUnit": str(getattr(unit_settings, "mass_unit", "NONE")),
        # In Blender, scale_length is already meters per Blender unit (e.g. 0.01 for cm).
        "oneUnitInMeters": scale_length if scale_length > 0 else None,
    }

if payload.get("includeRenderSettings", True):
    result["renderSettings"] = {
        "engine": scene.render.engine,
        "resolutionX": int(scene.render.resolution_x),
        "resolutionY": int(scene.render.resolution_y),
        "resolutionPercentage": int(scene.render.resolution_percentage),
        "samples": int(getattr(scene.cycles, "samples", 0)) if hasattr(scene, "cycles") else 0,
        "camera": scene.camera.name if scene.camera else None,
        "filmTransparent": bool(scene.render.film_transparent),
        "viewTransform": scene.view_settings.view_transform,
        "exposure": float(scene.view_settings.exposure),
    }

if payload.get("includeMissingFiles", False):
    result["missingFiles"] = extract_missing_files(payload.get("blendPath"))

if payload.get("includeLinkedLibraries", False):
    result["linkedLibraries"] = extract_linked_libraries(payload.get("blendPath"))

if payload.get("includeSceneStats", False):
    def compute_stats_for_objects(objs):
        by_type = {}
        for obj in objs:
            by_type[obj.type] = by_type.get(obj.type, 0) + 1

        data_objs = [o for o in objs if o.data is not None]
        unique_data = set(o.data for o in data_objs)
        linked_dups = len(data_objs) - len(unique_data)
        col_insts = sum(1 for o in objs if getattr(o, "instance_type", "NONE") != "NONE")
        total_instances = linked_dups + col_insts

        total_faces = 0
        total_verts = 0
        mesh_data_set = set()
        for o in objs:
            if o.type == "MESH" and o.data is not None:
                mesh_data_set.add(o.data)
                total_faces += len(o.data.polygons)
                total_verts += len(o.data.vertices)

        unique_faces = sum(len(m.polygons) for m in mesh_data_set)
        unique_verts = sum(len(m.vertices) for m in mesh_data_set)

        return {
            "objectCount": len(objs),
            "objects": len(objs),
            "instanceCount": total_instances,
            "instances": total_instances,
            "uniqueDataBlockCount": len(unique_data),
            "uniqueDataBlocks": len(unique_data),
            "byType": by_type,
            "types": by_type,
            "polycount": total_faces,
            "faces": total_faces,
            "polygons": total_faces,
            "vertices": total_verts,
            "uniqueFaces": unique_faces,
            "uniqueVertices": unique_verts,
            "meshEvaluation": "unevaluated",
            "meshEvaluationNote": "un-evaluated base mesh polycounts (raw mesh data-blocks before modifier stack evaluation)",
        }

    per_scene = []
    for s in bpy.data.scenes:
        s_stats = compute_stats_for_objects(list(s.objects))
        s_render = {
            "engine": s.render.engine,
            "resolutionX": int(s.render.resolution_x),
            "resolutionY": int(s.render.resolution_y),
            "resolutionPercentage": int(s.render.resolution_percentage),
            "samples": int(getattr(s.cycles, "samples", 0)) if hasattr(s, "cycles") else 0,
            "camera": s.camera.name if s.camera else None,
            "filmTransparent": bool(s.render.film_transparent),
            "viewTransform": s.view_settings.view_transform,
            "exposure": float(s.view_settings.exposure),
            "fps": int(s.render.fps) if hasattr(s.render, "fps") else None,
        }
        s_stats["name"] = s.name
        s_stats["renderSettings"] = s_render
        per_scene.append(s_stats)

    file_objs = list(bpy.data.objects)
    total_stats = compute_stats_for_objects(file_objs)
    total_stats["label"] = "total"
    total_stats["name"] = "total"
    total_stats["isTotal"] = True
    total_stats["sceneCount"] = len(bpy.data.scenes)

    stats_result = {
        "scenes": per_scene,
        "perScene": per_scene,
        "total": total_stats,
        "meshEvaluation": "unevaluated",
        "description": {
            "counts": "objectCount reflects Object data-blocks; instanceCount reflects linked duplicates sharing data-blocks and collection instances; uniqueDataBlockCount reflects distinct underlying data-blocks",
            "meshEvaluation": "un-evaluated mesh data (raw base mesh polycounts before modifier stack evaluation)",
        },
    }
    result["scene_stats"] = stats_result
    result["sceneStats"] = stats_result

print("__PI_BLENDER_JSON_START__")
print(json.dumps(result))
print("__PI_BLENDER_JSON_END__")
`;
}

/**
 * Run the background scene-info read for an already-resolved selection.
 *
 * Split out so a caller that needs the selection itself (blenderSceneInfo uses
 * it to trim the response payload) resolves it once and reuses it, instead of
 * each layer resolving the same options independently.
 */
async function getSceneInfoForSelection(
	cwd: string,
	manifest: {
		workspacePath: string;
		blendPath: string;
	},
	selection: SceneInfoSelection,
	signal: SceneInfoOptions["signal"],
): Promise<SceneInfoResult> {
	return await runBlenderJson<SceneInfoResult>({
		cwd,
		blendPath: manifest.blendPath,
		scriptSource: buildSceneInfoScript(),
		payload: {
			assetsDir: getBridgeAssetsDir(),
			blendPath: manifest.blendPath,
			includeObjects: selection.includeObjects,
			includeCollections: selection.includeCollections,
			includeMaterials: selection.includeMaterials,
			includeCameras: selection.includeCameras,
			includeCameraSettings: selection.includeCameraSettings,
			includeLights: selection.includeLights,
			includeRenderSettings: selection.includeRenderSettings,
			includeUnits: true,
			includeUv: selection.includeUv,
			includeArmatures: selection.includeArmatures,
			includeTextures: selection.includeTextures,
			includePaintSettings: selection.includePaintSettings,
			includeMissingFiles: selection.includeMissingFiles,
			includeLinkedLibraries: selection.includeLinkedLibraries,
			includeSceneStats: selection.includeSceneStats,
		},
		signal,
		timeoutMs: 60_000,
	});
}

export async function getSceneInfoFromManifest(
	cwd: string,
	manifest: {
		workspacePath: string;
		blendPath: string;
	},
	options: Omit<SceneInfoOptions, "cwd" | "workspace">,
): Promise<SceneInfoResult> {
	const selection = resolveSceneInfoSelection({
		cwd,
		workspace: manifest.workspacePath,
		...options,
	});

	return await getSceneInfoForSelection(cwd, manifest, selection, options.signal);
}

export async function blenderSceneInfo(options: SceneInfoOptions): Promise<SceneInfoResult> {
	const manifest = await loadWorkspaceManifest(options.cwd, options.workspace);
	const iteration = manifest.latestIteration > 0 ? manifest.latestIteration : 1;
	const { iterationDir } = getIterationPaths(manifest.workspacePath, iteration);
	await mkdir(iterationDir, { recursive: true });
	// Resolve the selection once and drive both the background read and the
	// response payload from it; resolving it in getSceneInfoFromManifest as well
	// was a second, redundant derivation of the same options.
	const selection = resolveSceneInfoSelection(options);
	const result = await getSceneInfoForSelection(options.cwd, manifest, selection, options.signal);
	let objectDetailResult = null;
	if (selection.includeObjectDetail && options.targetObject) {
		objectDetailResult = await blenderObjectDetail({
			cwd: options.cwd,
			workspace: options.workspace,
			objectName: options.targetObject,
			signal: options.signal,
		});
	}

	let usageGuessResult: UsageGuessResult | null = null;
	if (selection.includeUsageGuess) {
		usageGuessResult = await blenderUsageGuess({
			cwd: options.cwd,
			workspace: manifest.workspacePath,
			signal: options.signal,
		});
	}
	const sceneInfoResult: SceneInfoResult = {
		workspacePath: manifest.workspacePath,
		blendPath: manifest.blendPath,
		iteration,
		sceneInfoPath: join(iterationDir, "scene-info.json"),
		activeCameraName: result.activeCameraName,
		objects: result.objects,
		collections: result.collections,
		materials: result.materials,
		cameras: result.cameras,
		cameraSettings: result.cameraSettings,
		lights: result.lights,
		views: selection.includeViews ? Object.values(manifest.savedViews) : [],
		renderSettings: result.renderSettings,
		units: result.units,
		uv: selection.includeUv ? result.uv : [],
		armatures: selection.includeArmatures ? result.armatures : [],
		textures: selection.includeTextures ? result.textures : [],
		paintSettings: selection.includePaintSettings ? result.paintSettings : null,
		objectDetail: objectDetailResult,
		missingFiles: selection.includeMissingFiles ? result.missingFiles ?? null : null,
		linkedLibraries: selection.includeLinkedLibraries ? result.linkedLibraries ?? null : null,
		scene_stats: selection.includeSceneStats ? result.scene_stats ?? null : null,
		sceneStats: selection.includeSceneStats ? result.sceneStats ?? null : null,
		usageGuess: selection.includeUsageGuess ? usageGuessResult ?? null : null,
	};
	await writeFile(sceneInfoResult.sceneInfoPath, JSON.stringify(sceneInfoResult, null, 2), "utf-8");
	return sceneInfoResult;
}
