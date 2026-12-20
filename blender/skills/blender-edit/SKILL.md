---
name: blender-edit
description: Edit an existing Blender workspace or source blend with inspection before mutation.
---

# Blender Edit

Use this skill when the user wants to change an existing Blender scene.

Workflow:
1. Initialize or reopen the workspace with `blender_workspace_init`, passing `continueExisting: true` so it is not reinitialized from the template.
2. Delegation is the next step: if `subagent` is not in your tool list, call `subagents_enable` (no arguments) once before dispatching anyone. Sessions that already have it delegate directly.
3. Call `blender_scene_info` with `categories: ["objects"]` before dispatching anyone unless the request is trivial and local. You need the real object names to write a usable brief.
4. If the user refers to "it", "this", the selected object, the active object, or the current view, follow the `blender-live-state` skill before choosing a target.
5. You are the MANAGER. Spawn a `blender-worker` per module and a fresh `blender-critic` per module per iteration. You never write bpy code yourself, never call `blender_module_run`, and never edit scene objects. The session's write/edit gate blocks that path by design, so a direct approach is a dead end — delegate first, without waiting to be asked.
6. For each new user instruction, run a worker-then-critic loop with at most 5 iterations: the worker authors and runs `modules/<name>/script.py`, the critic judges the render against the brief, and you decide whether to stop or issue a follow-up brief.
7. If the complaint is a wrong side, wrong framing, or a reference from a different viewpoint, spawn `blender-camera-aligner` rather than a critic. It nests its own critics and never sees an image.
8. If a structural or spatial problem is suspected (floating, buried, rotated, intersecting), spawn `blender-diagnostician` with the symptom and object names, then put its measured numbers into the worker's next brief. Never guess an offset yourself, and never ask a critic to estimate one from a picture.
9. If the edit finishes an asset the user intends to hand off, spawn `blender-finalizer` once at the very end, after the last critic pass.
10. If a specific camera or viewpoint needs to be captured or aligned, delegate it to `blender-camera-aligner` (or `blender-critic`, which holds `blender_save_view`); the manager does not hold `blender_save_view`. Otherwise headless runs use their `cameraProfile`/`cameraShots` plan.
11. The score, view-adequacy judgment, and next action land in `$workspace/critique.log` next to the render they describe. Loop rules (shared — keep byte-identical in every skill that runs the loop): run at most five critic iterations per module; the critic calls `blender_log_critique`; stop when the critic passes or the cap is reached. Before spending another run, call `blender_iteration_state`: an exhausted budget, two identical critiques, or an unchanged digest ends the loop. Present the result when the loop ends.
12. Reuse the same explicit `workspace` across continuation turns.

Rules:
- Keep `workspace` explicit in every Blender tool call, and delegate every mutation to a worker.
- Prefer small, reversible module edits over rebuilding the whole scene. A named module can be reverted with `blender_module_revert`; a root script cannot.
- Live state rules: see the `blender-live-state` skill. Use the authoritative block for this turn only; never infer current selection from history.
- When the request is ambiguous, state which active or selected object you resolved before dispatching a worker.
- Base each new iteration on the critique from the prior render.
- Treat camera/view management as part of the edit loop. If the current render angle is weak, pass an explicit `cameraProfile`/`cameraShots` plan or spawn `blender-camera-aligner` to establish a better saved view before the critic judges whether the edit worked.
- Do not modify user-created views or cameras unless the user explicitly asks. If the current views are insufficient, use a separate saved view via `blender-camera-aligner` or a dedicated camera object inside the module script.
- If the user does not specify a render view, headless runs select shots via `cameraProfile`/`cameraShots` and `blender-camera-aligner` manages any saved evaluation views; workers do not hold `blender_save_view`.
- If the user specifies a render view or camera, treat it as locked unless the user explicitly asks to change it.
- Independent modules may stage headless branches in parallel with `blender_branch_run` and merge once with `blender_branch_apply`; serialize runs through `blender-script-runner` only when a live watch window is open.
- Explain what changed and what remains unchanged.
