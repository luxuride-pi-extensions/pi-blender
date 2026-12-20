/**
 * Lightweight Model Context Protocol (MCP) stdio façade for Blender tools.
 *
 * The exposed surface is resolved from capability bundles, not from a list
 * held here: the read and review bundles are the default, and the mutating
 * bundles are reachable only when a caller names them. An external client is
 * not a subagent and cannot be handed a narrower `tools:` line, so the bundle
 * table is the one place that decides what "read-only by default" means.
 *
 * Implements standard MCP 2024-11-05 protocol:
 * - initialize
 * - notifications/initialized
 * - ping
 * - tools/list
 * - tools/call
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import * as readline from "node:readline";
import { Value } from "typebox/value";
import { CAPABILITY_BUNDLES, CAPABILITY_BUNDLE_NAMES, type CapabilityBundleName } from "../blender/agent-policy.js";
import { OUTPUT_SCHEMAS } from "./output-schemas.js";
import { getTool } from "./tools.js";
import type { CoreToolDefinition } from "./types.js";

export const MCP_PROTOCOL_VERSION = "2024-11-05";
export const SUPPORTED_PROTOCOL_VERSIONS = ["2025-06-18", "2025-03-26", "2024-11-05"] as const;
export const MCP_SERVER_NAME = "pi-blender";
export const MCP_SERVER_VERSION = "0.2.0";

/** Read and review only (excluding arbitrary Python execution unless opted in). */
export const DEFAULT_MCP_BUNDLES: readonly CapabilityBundleName[] = ["blender.read", "blender.review"];

/** Arbitrary Python tools hidden from the default MCP surface unless explicitly opted in. */
export const MCP_OPT_IN_PYTHON_TOOLS: ReadonlySet<string> = new Set(["blender_read_only_python"]);

/** Opt-in for a mutating surface, comma-separated, e.g. "blender.read,blender.author". */
export const MCP_BUNDLES_ENV = "PI_BLENDER_MCP_BUNDLES";

/** Opt-in to expose blender_read_only_python without granting blender.author. */
export const MCP_ALLOW_PYTHON_ENV = "PI_BLENDER_MCP_ALLOW_PYTHON";

/** Maximum JSON-RPC request line length accepted over stdio (10 MiB). */
const MAX_LINE_BYTES = 10 * 1024 * 1024;

/**
 * Largest PNG sent as an MCP image block.
 *
 * Base64 inflates a payload by a third, so a 4 MiB render becomes ~5.5 MiB of
 * JSON in one response, which clients truncate or reject. Above this the path
 * in `structuredContent` is the better handle, and the caller can open the file
 * itself.
 */
export const MAX_IMAGE_CONTENT_BYTES = 4 * 1024 * 1024;

/** Tools whose job is to hand back a picture, and the field that holds it. */
const IMAGE_DELIVERY_FIELD: Record<string, string> = {
	blender_render: "outputPath",
	blender_montage: "montagePath",
	blender_compare: "montagePath",
};

const STABLE_PATH_FIELD: Record<string, string> = {
	blender_scene_info: "blendPath",
	blender_branch_run: "branchPath",
	blender_branch_apply: "blendPath",
	blender_export_asset: "exportPath",
};

export type McpErrorCode = "EXECUTION_ERROR" | "VALIDATION_ERROR" | "LOCK_CONFLICT";

/**
 * Which bundle names an MCP server serves.
 */
export function resolveMcpBundles(options?: McpServerOptions, env: NodeJS.ProcessEnv = process.env): readonly string[] {
	if (options?.bundles) return options.bundles;
	const fromEnv = (env[MCP_BUNDLES_ENV] ?? "")
		.split(",")
		.map((name) => name.trim())
		.filter(Boolean);
	return fromEnv.length > 0 ? fromEnv : DEFAULT_MCP_BUNDLES;
}

/** Resolves bundle names to registry tools; an unknown name is a startup error. */
export function toolsForBundles(
	bundleNames: readonly string[],
	options?: { allowPython?: boolean },
): CoreToolDefinition[] {
	const allowPython = options?.allowPython === true || bundleNames.includes("blender.author");
	const tools: CoreToolDefinition[] = [];
	for (const name of bundleNames) {
		const bundle = Object.hasOwn(CAPABILITY_BUNDLES, name)
			? CAPABILITY_BUNDLES[name as CapabilityBundleName]
			: undefined;
		if (!bundle) {
			throw new Error(
				`Unknown MCP capability bundle "${name}". Valid bundles: ${CAPABILITY_BUNDLE_NAMES.join(", ")}.`,
			);
		}
		for (const toolName of bundle) {
			if (!allowPython && MCP_OPT_IN_PYTHON_TOOLS.has(toolName)) continue;
			const tool = getTool(toolName);
			if (tool && !tools.some((existing) => existing.name === tool.name)) tools.push(tool);
		}
	}
	return tools;
}

function countsFor(toolName: string, details: Record<string, unknown>): Record<string, number> | null {
	const length = (value: unknown) => (Array.isArray(value) ? value.length : undefined);
	const numericOrLength = (value: unknown) =>
		typeof value === "number" && Number.isFinite(value) ? value : length(value);
	if (toolName === "blender_scene_info") {
		return {
			objects: length(details.objects) ?? 0,
			materials: length(details.materials) ?? 0,
			collections: length(details.collections) ?? 0,
		};
	}
	if (toolName === "blender_branch_apply") {
		return {
			applied: length(details.applied) ?? 0,
			skipped: length(details.skipped) ?? 0,
			missing: length(details.missing) ?? 0,
		};
	}
	if (toolName === "blender_export_asset") {
		const counts: Record<string, number> = {};
		for (const key of ["bytes", "meshCount"] as const) {
			if (typeof details[key] === "number" && Number.isFinite(details[key])) {
				counts[key] = details[key] as number;
			}
		}
		for (const key of ["objects", "textures", "images"] as const) {
			const count = numericOrLength(details[key]);
			if (count !== undefined) counts[key] = count;
		}
		return Object.keys(counts).length > 0 ? counts : null;
	}
	return null;
}

function stableStructuredContent(toolName: string, details: unknown): unknown {
	if (!details || typeof details !== "object" || Array.isArray(details)) return details;
	if (!Object.hasOwn(OUTPUT_SCHEMAS, toolName)) return details;
	const record = details as Record<string, unknown>;
	const enriched: Record<string, unknown> = { ...record };
	const pathField = Object.hasOwn(STABLE_PATH_FIELD, toolName) ? STABLE_PATH_FIELD[toolName] : undefined;
	if (enriched.path === undefined && pathField && typeof record[pathField] === "string") {
		enriched.path = record[pathField];
	}
	if (enriched.digest === undefined && typeof record.stateDigest === "string") enriched.digest = record.stateDigest;
	if (enriched.validation === undefined) {
		if (record.preflight !== undefined) enriched.validation = record.preflight;
		else if (record.validation !== undefined) enriched.validation = record.validation;
	}
	if (enriched.validation === null && toolName === "blender_export_asset") {
		// Allowed by EXPORT_VALIDATION_OUTPUT_SCHEMA; omit null only when not present.
	}
	if (toolName === "blender_branch_apply" && enriched.status === undefined) {
		enriched.status = Array.isArray(record.skipped) && record.skipped.length > 0 ? "conflict" : "applied";
	}
	if (enriched.counts === undefined) {
		const counts = countsFor(toolName, record);
		if (counts) enriched.counts = counts;
	}
	return enriched;
}

function imageBlocks(toolName: string, details: unknown, cwd: string): unknown[] {
	const field = Object.hasOwn(IMAGE_DELIVERY_FIELD, toolName) ? IMAGE_DELIVERY_FIELD[toolName] : undefined;
	if (!field || !details || typeof details !== "object" || Array.isArray(details)) return [];
	const value = (details as Record<string, unknown>)[field];
	if (typeof value !== "string") return [];
	const file = isAbsolute(value) ? value : resolve(cwd, value);
	try {
		const stat = statSync(file);
		if (!stat.isFile() || stat.size === 0 || stat.size > MAX_IMAGE_CONTENT_BYTES) return [];
		return [{ type: "image", data: readFileSync(file).toString("base64"), mimeType: "image/png" }];
	} catch {
		return [];
	}
}

export function errorCodeFor(message: string): McpErrorCode {
	if (/\block\b|lease|contend|conflict|already (?:running|held|open)|owned by|in use/i.test(message)) {
		return "LOCK_CONFLICT";
	}
	if (/invalid|must be|must |required|unknown |not found|no such|expected|needs /i.test(message)) {
		return "VALIDATION_ERROR";
	}
	return "EXECUTION_ERROR";
}

function errorCodeFromError(error: unknown, message: string): McpErrorCode {
	if (error && typeof error === "object" && "code" in error) {
		const code = (error as { code?: unknown }).code;
		if (code === "LOCK_CONFLICT" || code === "VALIDATION_ERROR" || code === "EXECUTION_ERROR") {
			return code;
		}
	}
	return errorCodeFor(message);
}

export interface JsonRpcRequest {
	jsonrpc?: string;
	id?: string | number | null;
	method: string;
	params?: any;
}

export interface JsonRpcResponse {
	jsonrpc: "2.0";
	id: string | number | null;
	result?: any;
	error?: {
		code: number;
		message: string;
		data?: unknown;
	};
}

export interface McpServerOptions {
	input?: NodeJS.ReadableStream;
	output?: NodeJS.WritableStream;
	cwd?: string;
	/** Direct tool override for tests and embedders; bypasses bundle resolution. */
	tools?: CoreToolDefinition[];
	/** Capability bundles to serve; defaults to `PI_BLENDER_MCP_BUNDLES` or read+review. */
	bundles?: readonly string[];
	/** Explicit opt-in to expose blender_read_only_python over MCP. */
	allowPython?: boolean;
	/** Environment to read `PI_BLENDER_MCP_BUNDLES` from; injected so tests are hermetic. */
	env?: NodeJS.ProcessEnv;
	serverName?: string;
	serverVersion?: string;
}

export interface McpServerInstance {
	tools: CoreToolDefinition[];
	bundles: readonly string[];
	handleMessage: (message: string | JsonRpcRequest) => Promise<JsonRpcResponse | null>;
	start: () => void;
	close: () => void;
	waitForIdle: () => Promise<void>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidRpcId(id: unknown): id is string | number | null {
	return id === null || typeof id === "string" || (typeof id === "number" && Number.isFinite(id));
}

export function createMcpServer(options?: McpServerOptions): McpServerInstance {
	const env = options?.env ?? process.env;
	const bundles = resolveMcpBundles(options, env);
	const allowPython =
		options?.allowPython === true || /^(1|true|yes)$/i.test(env[MCP_ALLOW_PYTHON_ENV] ?? "");
	const tools = options?.tools ?? toolsForBundles(bundles, { allowPython });
	const serverName = options?.serverName ?? MCP_SERVER_NAME;
	const serverVersion = options?.serverVersion ?? MCP_SERVER_VERSION;
	const defaultCwd = options?.cwd ?? process.cwd();

	let rl: readline.Interface | null = null;
	const inFlight = new Map<string | number, AbortController>();
	const activeTasks = new Set<Promise<void>>();

	function negotiateProtocolVersion(clientVersion: unknown): string {
		if (typeof clientVersion === "string" && (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(clientVersion)) {
			return clientVersion;
		}
		return MCP_PROTOCOL_VERSION;
	}

	async function handleRequest(request: JsonRpcRequest): Promise<JsonRpcResponse | null> {
		const id = request.id !== undefined ? request.id : null;
		const method = request.method;
		const isNotification = request.id === undefined;

		try {
			switch (method) {
				case "initialize": {
					const protocolVersion = negotiateProtocolVersion(request.params?.protocolVersion);
					if (isNotification) return null;
					return {
						jsonrpc: "2.0",
						id,
						result: {
							protocolVersion,
							capabilities: {
								tools: {},
							},
							serverInfo: {
								name: serverName,
								version: serverVersion,
							},
						},
					};
				}

				case "notifications/initialized":
				case "initialized": {
					return null;
				}

				case "notifications/cancelled": {
					const cancelledId = request.params?.requestId;
					if (typeof cancelledId === "string" || typeof cancelledId === "number") {
						const controller = inFlight.get(cancelledId);
						if (controller) {
							controller.abort(new Error(String(request.params?.reason ?? "Request cancelled by client.")));
							inFlight.delete(cancelledId);
						}
					}
					return null;
				}

				case "ping": {
					if (isNotification) return null;
					return {
						jsonrpc: "2.0",
						id,
						result: {},
					};
				}

				case "tools/list": {
					if (isNotification) return null;
					return {
						jsonrpc: "2.0",
						id,
						result: {
							tools: tools.map((tool) => {
								const outputSchema = Object.hasOwn(OUTPUT_SCHEMAS, tool.name)
									? OUTPUT_SCHEMAS[tool.name]
									: undefined;
								return {
									name: tool.name,
									description: tool.description,
									inputSchema: tool.parameters,
									...(outputSchema ? { outputSchema } : {}),
									...(tool.annotations ? { annotations: tool.annotations } : {}),
								};
							}),
						},
					};
				}

				case "tools/call": {
					if (isNotification) return null;
					const toolName = request.params?.name;
					const rawArgs = request.params?.arguments;
					if (rawArgs !== undefined && !isPlainObject(rawArgs)) {
						const message = "Tool arguments must be a JSON object.";
						return {
							jsonrpc: "2.0",
							id,
							result: {
								content: [{ type: "text", text: message }],
								structuredContent: { code: "VALIDATION_ERROR", message },
								isError: true,
							},
						};
					}
					const toolArgs = (rawArgs ?? {}) as Record<string, unknown>;

					const targetTool = tools.find((t) => t.name === toolName);
					if (!targetTool) {
						return {
							jsonrpc: "2.0",
							id,
							result: {
								content: [{ type: "text", text: `Tool "${toolName}" not found` }],
								structuredContent: { code: "VALIDATION_ERROR", message: `Tool "${toolName}" not found` },
								isError: true,
							},
						};
					}

					if (targetTool.parameters && typeof targetTool.parameters === "object") {
						try {
							if (!Value.Check(targetTool.parameters as Parameters<typeof Value.Check>[0], toolArgs)) {
								const errors = [...Value.Errors(targetTool.parameters as Parameters<typeof Value.Errors>[0], toolArgs)]
									.slice(0, 5)
									.map((err) => `${err.instancePath || "/"}: ${err.message}`)
									.join("; ");
								const message = `Invalid arguments for ${targetTool.name}: ${errors || "schema validation failed"}.`;
								return {
									jsonrpc: "2.0",
									id,
									result: {
										content: [{ type: "text", text: message }],
										structuredContent: { code: "VALIDATION_ERROR", message },
										isError: true,
									},
								};
							}
						} catch {
							// Ignore non-TypeBox stub schemas in unit tests.
						}
					}

					const controller = new AbortController();
					if (typeof id === "string" || typeof id === "number") {
						inFlight.set(id, controller);
					}
					try {
						// Never let caller arguments override server defaultCwd.
						const toolResult = await targetTool.execute(toolArgs, {
							cwd: defaultCwd,
							signal: controller.signal,
						});
						const message = toolResult.content
							.map((block) => block.text)
							.join("\n")
							.slice(0, 2000);
						const structuredContent = toolResult.isError
							? { code: errorCodeFor(message), message }
							: stableStructuredContent(targetTool.name, toolResult.details);
						return {
							jsonrpc: "2.0",
							id,
							result: {
								content: [
									...toolResult.content,
									...imageBlocks(targetTool.name, toolResult.details, defaultCwd),
								],
								...(structuredContent !== null &&
								typeof structuredContent === "object" &&
								!Array.isArray(structuredContent)
									? { structuredContent }
									: {}),
								isError: toolResult.isError ?? false,
							},
						};
					} catch (err) {
						const message = err instanceof Error ? err.message : String(err);
						return {
							jsonrpc: "2.0",
							id,
							result: {
								content: [{ type: "text", text: message }],
								structuredContent: { code: errorCodeFromError(err, message), message },
								isError: true,
							},
						};
					} finally {
						if (typeof id === "string" || typeof id === "number") {
							inFlight.delete(id);
						}
					}
				}

				default: {
					if (isNotification) return null;
					return {
						jsonrpc: "2.0",
						id,
						error: {
							code: -32601,
							message: `Method not found: ${method}`,
						},
					};
				}
			}
		} catch (err) {
			if (isNotification) return null;
			return {
				jsonrpc: "2.0",
				id,
				error: {
					code: -32603,
					message: `Internal error: ${err instanceof Error ? err.message : String(err)}`,
				},
			};
		}
	}

	async function handleMessage(message: string | JsonRpcRequest): Promise<JsonRpcResponse | null> {
		let request: JsonRpcRequest;
		if (typeof message === "string") {
			if (Buffer.byteLength(message, "utf-8") > MAX_LINE_BYTES) {
				return {
					jsonrpc: "2.0",
					id: null,
					error: {
						code: -32600,
						message: `Request exceeds maximum size of ${MAX_LINE_BYTES} bytes`,
					},
				};
			}
			const trimmed = message.trim();
			if (!trimmed) return null;
			try {
				request = JSON.parse(trimmed);
			} catch (parseError) {
				return {
					jsonrpc: "2.0",
					id: null,
					error: {
						code: -32700,
						message: `Parse error: ${parseError instanceof Error ? parseError.message : String(parseError)}`,
					},
				};
			}
		} else {
			request = message;
		}

		if (
			!request ||
			typeof request !== "object" ||
			Array.isArray(request) ||
			typeof request.method !== "string" ||
			(request.jsonrpc !== undefined && request.jsonrpc !== "2.0") ||
			(request.id !== undefined && !isValidRpcId(request.id))
		) {
			return {
				jsonrpc: "2.0",
				id:
					request && typeof request === "object" && !Array.isArray(request) && isValidRpcId(request.id)
						? request.id
						: null,
				error: {
					code: -32600,
					message: "Invalid Request",
				},
			};
		}

		return handleRequest(request);
	}

	function start() {
		if (rl) return;
		const input = options?.input ?? process.stdin;
		const output = options?.output ?? process.stdout;
		output.on?.("error", (error: NodeJS.ErrnoException) => {
			if (error?.code === "EPIPE") {
				close();
				return;
			}
			console.error("[pi-blender-mcp] Output stream error:", error);
		});

		rl = readline.createInterface({
			input,
			terminal: false,
		});

		let lineQueue = Promise.resolve();
		rl.on("line", (line: string) => {
			// Handle cancellation and ping immediately so they are never blocked
			// behind long-running tool calls.
			let peekMethod: string | undefined;
			try {
				const parsed = JSON.parse(line);
				if (parsed && typeof parsed === "object" && typeof parsed.method === "string") {
					peekMethod = parsed.method;
				}
			} catch {
				// Let lineQueue emit the ordered -32700 parse error.
			}
			const runLine = () =>
				handleMessage(line).then((response) => {
					if (response) {
						output.write(`${JSON.stringify(response)}\n`);
					}
				});
			let task: Promise<void>;
			if (peekMethod === "notifications/cancelled" || (peekMethod === "ping" && inFlight.size > 0)) {
				task = runLine().catch((err) => {
					console.error("[pi-blender-mcp] Line processing error:", err);
				});
			} else {
				task = lineQueue
					.then(runLine)
					.catch((err) => {
						console.error("[pi-blender-mcp] Line processing error:", err);
					});
				lineQueue = task;
			}
			activeTasks.add(task);
			task.finally(() => {
				activeTasks.delete(task);
			});
		});
	}

	async function waitForIdle(): Promise<void> {
		while (activeTasks.size > 0) {
			await Promise.allSettled([...activeTasks]);
		}
	}

	function close() {
		for (const controller of inFlight.values()) {
			controller.abort(new Error("MCP server closed."));
		}
		inFlight.clear();
		if (rl) {
			rl.close();
			rl = null;
		}
	}

	return {
		tools,
		bundles,
		handleMessage,
		start,
		close,
		waitForIdle,
	};
}

export async function runMcpServer(options?: McpServerOptions): Promise<void> {
	const server = createMcpServer(options);
	server.start();

	await new Promise<void>((resolve) => {
		const input: NodeJS.ReadableStream = options?.input ?? process.stdin;
		input.on("end", () => resolve());
		input.on("close", () => resolve());
	});
	await server.waitForIdle();
	server.close();
}
