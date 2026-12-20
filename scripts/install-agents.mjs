#!/usr/bin/env node
/**
 * Generate the machine-specific copies of the bundled agent definitions.
 *
 * The files in blender/agents/ are the source of truth and stay portable. Their
 * `extensions:` frontmatter cannot be: pi-subagents resolves only `./` and
 * `../` entries, relative to the agent file itself, with no `~` and no
 * environment-variable expansion (src/agents/agents.js:1802-1813). The extension
 * under test and the todo package both live outside the agents directory, so a
 * relative path cannot reach them either — a placeholder plus this script is the
 * only way to keep a real absolute path out of version control.
 *
 * One file in the source directory is NOT installed: blender-manager.md is a
 * PROMPT read at runtime by getManagerPrompt() in config.ts, because the
 * /blender command session IS the manager. Installing it would leave a spawnable
 * `blender-manager` in ~/.pi/agent/agents whose prompt drifts from the one the
 * user is actually watching. `retired` below deletes an already-installed copy
 * of it, because an add-only installer would leave that stale shadow in place
 * forever.
 *
 * Usage:
 *   npm run install:agents                  # infer both paths
 *   npm run install:agents -- --todo=DIR    # pin the todo package directory
 *   npm run install:agents -- --out=DIR     # write somewhere other than ~/.pi/agent/agents
 *   npm run install:agents -- --check       # verify installed copies are in sync, write nothing
 *   npm run install:agents -- --extension=DIR  # pin the pi-blender extension directory
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { checkTemplate } from "./agent-template-checks.mjs";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SOURCE_DIR = join(REPO_ROOT, "blender", "agents");

/**
 * Where pi keeps its agent directory.
 *
 * Overridable for the same reason the other two installers honour it: a
 * non-default pi home is a real configuration, and a hardcoded ~/.pi here means
 * an install run against one writes into the OTHER one's real agent directory —
 * which then loads the wrong extension entirely, with nothing reporting it.
 * Kept in step with the shared core's getPiAgentDir() so all four agree.
 */
const PI_HOME = process.env.PI_HOME ?? join(homedir(), ".pi");
const PI_AGENT_DIR = process.env.PI_AGENT_DIR ?? join(PI_HOME, "agent");

const EXTENSION_PLACEHOLDER = "/path/to/pi-blender";
const TODO_PLACEHOLDER = "/path/to/rpiv-todo/index.ts";
const TODO_PACKAGE = "@juicesharp/rpiv-todo";

function parseArgs(argv) {
	const options = { out: join(PI_AGENT_DIR, "agents"), check: false };
	for (const arg of argv) {
		if (arg === "--check") {
			options.check = true;
		} else if (arg.startsWith("--out=")) {
			options.out = resolve(arg.slice("--out=".length));
		} else if (arg.startsWith("--extension=")) {
			options.extensionDir = resolve(arg.slice("--extension=".length));
		} else if (arg.startsWith("--todo=")) {
			options.todoDir = resolve(arg.slice("--todo=".length));
		} else {
			throw new Error(`Unrecognised argument: ${arg}`);
		}
	}
	return options;
}

/**
 * Locate the installed pi-blender extension. It is normally a copy of this repo
 * under ~/.pi/agent/extensions/, but a developer running from a checkout would
 * point that at the checkout instead, so prefer an explicit flag and then an
 * already-installed copy, and fall back to the repo itself.
 */
function resolveExtensionDir(options) {
	if (options.extensionDir) return options.extensionDir;
	const installed = join(PI_AGENT_DIR, "extensions", "pi-blender");
	if (existsSync(join(installed, "package.json"))) return installed;
	return REPO_ROOT;
}

function resolveTodoEntry(options) {
	if (options.todoDir) return join(options.todoDir, "index.ts");
	const candidate = join(PI_AGENT_DIR, "npm", "node_modules", TODO_PACKAGE, "index.ts");
	if (existsSync(candidate)) return candidate;
	throw new Error(
		`Could not find ${TODO_PACKAGE} at ${candidate}. Install it into that npm tree, or pass ` +
			"--todo=DIR pointing at the package directory. The path is resolved under PI_AGENT_DIR, so a " +
			"non-default pi home needs the package installed there too.",
	);
}

function substitute(source, replacements) {
	let output = source;
	for (const [placeholder, value] of replacements) {
		output = output.replaceAll(placeholder, value);
	}
	return output;
}

/**
 * Files that used to be installed here and must NOT be any more.
 *
 * The first is a prompt, not a template: /blender no longer spawns a manager,
 * the session that ran the command is the manager. Delete the installed copy so
 * nothing can spawn the stale one.
 */
const retired = ["blender-manager.md"];

/**
 * Files that live in this directory and are prompts, not agent definitions.
 *
 * They are excluded by name rather than retired afterwards, because the glob
 * below installs EVERY *.md it finds. An agent definition is a spawnable
 * prompt; a prompt with no `name:` in its frontmatter is still a file a spawn
 * could try to load, so the cost of installing one by mistake is a nameless
 * agent rather than a harmless extra file.
 *
 * blender-manager.md is also in `retired` because an old copy may already be
 * installed from before it became a prompt, and add-only would leave it.
 */
const notAgents = ["exchange.md"];

/**
 * Whether an extension directory pi can actually load is resolvable, which is
 * what the shared checks ask about when a template names a `blender_*` tool.
 */
function extensionIsResolvable(extension) {
	const candidate = join(PI_AGENT_DIR, "extensions", extension);
	if (extension === "pi-blender") {
		return existsSync(join(candidate, "package.json")) || existsSync(join(REPO_ROOT, "package.json"));
	}
	return existsSync(candidate);
}

const options = parseArgs(process.argv.slice(2));
const extensionDir = resolveExtensionDir(options);

const sources = readdirSync(SOURCE_DIR)
	.filter((name) => name.endsWith(".md") && !retired.includes(name) && !notAgents.includes(name))
	.sort();

if (sources.length === 0) {
	console.error(`No agent definitions found in ${SOURCE_DIR}`);
	process.exit(1);
}

const needsTodo = sources.some((name) => readFileSync(join(SOURCE_DIR, name), "utf8").includes(TODO_PLACEHOLDER));
const todoEntry = needsTodo ? resolveTodoEntry(options) : undefined;
const replacements = [[EXTENSION_PLACEHOLDER, extensionDir]];
if (todoEntry !== undefined) replacements.push([TODO_PLACEHOLDER, todoEntry]);

let drifted = 0;
let warned = 0;
for (const name of sources) {
	const target = join(options.out, name);
	const original = readFileSync(join(SOURCE_DIR, name), "utf8");
	const expected = substitute(original, replacements);

	// Checks run on the STAMPED text, because that is what gets installed: a
	// template naming a tool its tools: omits produces a child that is handed
	// an uncallable tool and never says so.
	for (const problem of checkTemplate(expected, { isResolvable: extensionIsResolvable })) {
		console.error(`WARNING ${name}: ${problem}`);
		warned += 1;
	}

	if (options.check) {
		if (!existsSync(target)) {
			console.error(`MISSING  ${target}`);
			drifted += 1;
			continue;
		}
		const actual = readFileSync(target, "utf8");
		// Comparing digests keeps this to a single line of output per file and
		// avoids dumping a whole agent definition into the terminal.
		const a = createHash("sha256").update(actual).digest("hex");
		const b = createHash("sha256").update(expected).digest("hex");
		if (a !== b) {
			console.error(`DRIFT    ${name}`);
			drifted += 1;
		} else {
			console.log(`in sync  ${name}`);
		}
		continue;
	}

	mkdirSync(dirname(target), { recursive: true });
	writeFileSync(target, expected);
	console.log(`wrote    ${target}`);
}

for (const file of retired) {
	const destination = join(options.out, file);
	if (!existsSync(destination)) continue;
	if (options.check) {
		console.error(`RETIRED  ${destination}`);
		drifted += 1;
		continue;
	}
	unlinkSync(destination);
	console.log(`retired  ${destination}`);
}

if (options.check) {
	if (drifted > 0) {
		console.error(`\n${drifted} of ${sources.length} agent definition(s) are not in sync. Run: npm run install:agents`);
		process.exit(1);
	}
	console.log(`\nAll ${sources.length} agent definitions are in sync.`);
	if (warned > 0) console.log(`${warned} template problem(s) reported above.`);
} else {
	console.log(`\nInstalled ${sources.length} agent definition(s) into ${options.out}`);
	console.log(`  extension: ${extensionDir}`);
	if (todoEntry !== undefined) console.log(`  todo:      ${todoEntry}`);
}
