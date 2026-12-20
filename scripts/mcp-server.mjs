#!/usr/bin/env node
/**
 * Standalone stdio MCP server for pi-blender.
 *
 * Exposes read-only Blender capabilities to any third-party Model Context Protocol client:
 * - blender_session_context
 * - blender_scene_info
 * - blender_geometry_probe
 * - blender_image_probe
 *
 * `blender_read_only_python` is excluded from the default MCP surface unless
 * explicitly opted in (`allowPython: true`, `PI_BLENDER_MCP_ALLOW_PYTHON=1`, or
 * the `"blender.author"` bundle).
 *
 * Runs over standard input and standard output using newline-delimited JSON-RPC 2.0.
 */

import { resolveJiti } from "./jiti-resolver.mjs";

async function loadMcpServer() {
	try {
		return await import("../core/mcp-server.ts");
	} catch (nativeErr) {
		try {
			const jitiPath = resolveJiti();
			const { createJiti } = await import(jitiPath);
			const jiti = createJiti(import.meta.url, { interopDefault: true });
			return await jiti.import("../core/mcp-server.ts");
		} catch {
			// fall through
		}
		throw nativeErr;
	}
}

const { runMcpServer } = await loadMcpServer();
await runMcpServer();
