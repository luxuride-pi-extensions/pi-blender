import { constants } from "node:fs";
import { copyFile, mkdir, open, realpath, rm, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import type {
	AddReferenceOptions,
	AddReferenceResult,
	BlenderReference,
	BlenderWorkspaceManifest,
} from "./types.js";
import { nowIso } from "./utils.js";
import { downloadReferenceImage } from "./reference-sources.js";
import { getManifestPath, loadWorkspaceManifest, readManifest, updateManifest } from "./workspace.js";

/** Extensions the manager and critics can actually reason about. */
const REFERENCE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp"]);

/**
 * Make a safe, collision-free filename from a caller-supplied id.
 *
 * The id reaches us from a model, so it is treated as untrusted: anything that
 * is not a letter, digit, dash, or underscore becomes a dash, and the result is
 * capped so a long caption-derived id cannot run past filesystem limits.
 */
function sanitizeReferenceId(raw: string): string {
	const cleaned = raw
		.trim()
		.replace(/[^A-Za-z0-9_-]+/g, "-")
		.replace(/-{2,}/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 64);
	return cleaned.length > 0 ? cleaned : "reference";
}

async function cleanupDownloaded(path: string | undefined): Promise<void> {
	if (path) await rm(path, { force: true }).catch(() => undefined);
}

function describeFailure(action: string, target: string, error: unknown): Error {
	const reason = error instanceof Error ? error.message : String(error);
	return new Error(`Unable to ${action} ${target}: ${reason}`);
}

async function assertReadableImage(path: string): Promise<number> {
	try {
	 const stats = await stat(path);
		if (!stats.isFile()) {
			throw new Error("it is not a regular file");
		}
		if (stats.size === 0) {
			throw new Error("the file is empty");
		}
		const handle = await open(path, "r");
		const magic = Buffer.alloc(12);
		let bytesRead = 0;
		try {
			({ bytesRead } = await handle.read(magic, 0, 12, 0));
		} finally {
			await handle.close();
		}
		const header = magic.subarray(0, bytesRead);
		const isPng = header.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
		const isJpeg = header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
		const isGif = header.subarray(0, 4).toString("ascii") === "GIF8";
		const isWebp =
			header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP";
		const isBmp = header.subarray(0, 2).toString("ascii") === "BM";
		if (!isPng && !isJpeg && !isGif && !isWebp && !isBmp) {
			throw new Error("the bytes are not a PNG, JPEG, GIF, WebP or BMP image");
		}
		return stats.size;
	} catch (error) {
		throw describeFailure("read reference image", path, error);
	}
}

export function getReferencesDir(workspacePath: string): string {
	return join(workspacePath, "references");
}

/** Longest a part name may be before it reads as a sentence, not a part. */
const MAX_PART_LENGTH = 60;
/** Most a part name may be before it reads as a description of one. */
const MAX_PART_WORDS = 8;
/** A lone fragment is a feature note; two or more is a parts list. */
const MIN_PARTS = 2;
/** More parts than this is a description being parsed as a list. */
const MAX_PARTS = 8;

/**
 * A part name as it will be stored and matched against a critic's checklist.
 *
 * Exported because the checklist matcher in `critique.ts` normalises the same
 * way: a reference saying "Handle " and a critic answering "handle" have to be
 * the same part, or the check reads as an omission.
 */
export function normalizePartName(raw: string): string {
	return raw.trim().replace(/\s+/g, " ");
}

/**
 * The parts named in a reference caption, or the list the describer wrote.
 *
 * A caption that already carries a list — `Parts: handle, rim, base`, or the
 * describer's `Notable features: ...` line — is where parts come from without a
 * new argument: the manager's brief is built from the describer's text, so the
 * parts the describer saw are already in the caption it handed over.
 *
 * A caption with no such line yields NO parts rather than a guess. The parts
 * list drives a fail-closed check, so inventing one turns "the critic answered
 * nothing" into "the model is missing something", which is the worse of the two
 * errors; and prose a manager wrote about a photograph ("a white mug on a table,
 * lit from the left") parses as a list just as readily as a real one does. The
 * fragments still have to look like part names — short, few words — because the
 * describer's line also carries silhouette and material notes.
 */
export function extractReferenceParts(caption: string): string[] {
	const line = caption
		.split("\n")
		.map((entry) => entry.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, ""))
		.find((entry) => /^(?:notable features|parts|features)\s*:/i.test(entry));
	// Only a labelled list is trusted. Prose a manager wrote about a photograph —
	// "a white mug on a table, lit from the left" — is shaped like a list too, and
	// parsing it would invent parts, which turns "the critic answered nothing"
	// into "the model is missing something": the worse of the two errors.
	if (!line) return [];
	const source = line.replace(/^[^:]*:/, "");
	const fragments = source
		.split(/[;,\n•|/]+/)
		.map(normalizePartName)
		.map((fragment) => fragment.replace(/[.]+$/, ""))
		.filter((fragment) => fragment.length > 0)
		.filter((fragment) => fragment.length <= MAX_PART_LENGTH)
		.filter((fragment) => fragment.split(" ").length <= MAX_PART_WORDS);
	// "Silhouette: ..." and "proportions ..." are feature CATEGORIES in the
	// describer's report, not parts of the object, and a checklist that demands a
	// part called "silhouette" fails every model built from that reference.
	const parts = fragments.filter((fragment) => !/^(?:silhouette|proportions|proportion|materials?|material cues?|colou?r|texture|style)$/i.test(fragment));
	if (parts.length < MIN_PARTS) return [];
	const unique: string[] = [];
	for (const part of parts.slice(0, MAX_PARTS)) {
		if (unique.some((existing) => existing.toLowerCase() === part.toLowerCase())) continue;
		unique.push(part);
	}
	return unique.length >= MIN_PARTS ? unique : [];
}

/**
 * Register a reference image with a workspace.
 *
 * The file is COPIED into `<workspace>/references/` rather than referenced in
 * place. That costs disk once per reference and buys three things: the
 * workspace stays self-contained if the user moves or deletes the original, a
 * critic reading the path cannot be handed a path that no longer exists, and
 * the manifest can list every reference the build is being judged against.
 */
export async function blenderAddReference(options: AddReferenceOptions): Promise<AddReferenceResult> {
	const manifest = await loadWorkspaceManifest(options.cwd, options.workspace);
	const referencesDir = getReferencesDir(manifest.workspacePath);
	await mkdir(referencesDir, { recursive: true });

	if (!options.path && !options.url) {
		throw new Error("A reference needs either a local path or an HTTPS url.");
	}
	if (options.path && options.url) {
		throw new Error("Pass either a local path or a url, not both.");
	}
	let downloaded: string | undefined;
	let sourcePath: string;
	try {
		if (options.url) {
			sourcePath = downloaded = await downloadReferenceImage(options.url, referencesDir, { signal: options.signal });
		} else {
			const candidate = isAbsolute(options.path as string)
				? resolve(options.path as string)
				: resolve(options.cwd, options.path as string);
			const canonicalSource = await realpath(candidate);
			const roots = [resolve(options.cwd), resolve(manifest.workspacePath)];
			const allowed = await Promise.all(
				roots.map(async (root) => {
					try {
						const canonicalRoot = await realpath(root);
						const rel = relative(canonicalRoot, canonicalSource);
						return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
					} catch {
						return false;
					}
				}),
			);
			if (!allowed.some(Boolean)) {
				throw new Error(
					`Reference path "${options.path}" (${canonicalSource}) is outside allowed directories (${roots.join(", ")}).`,
				);
			}
			sourcePath = canonicalSource;
		}
	} catch (error) {
		throw describeFailure("download reference image", options.url ?? String(options.path), error);
	}
	try {
	const extension = extname(sourcePath).toLowerCase();
	if (!REFERENCE_EXTENSIONS.has(extension)) {
		throw new Error(
			`Reference "${options.url ?? options.path}" is not a supported image. Supported: ${[...REFERENCE_EXTENSIONS].join(", ")}.`,
		);
	}
	await assertReadableImage(sourcePath);

	const caption = options.caption.trim();
	if (caption.length === 0) {
		// A caption is the only thing the manager can know about an image it is
		// forbidden to read. Without one, a reference is a wasted pairing: the
		// worker cannot build from it and the critic cannot judge against it.
		throw new Error(
			'A reference needs a caption describing what the image depicts. The manager cannot read image files, so this text is the only thing that will tell the worker what to build or the critic what to compare against.',
		);
	}

	const stem = sanitizeReferenceId(options.id ?? basename(sourcePath, extname(sourcePath)));

	// Disambiguate atomically with COPYFILE_EXCL so concurrent calls cannot
	// overwrite each other's reference file.
	let id = stem;
	let targetPath = join(referencesDir, `${id}${extension}`);
	let suffix = 2;
	while (true) {
		const existing = await readManifest(manifest.workspacePath);
		const taken = existing?.references?.some((reference) => reference.id === id) ?? false;
		if (taken) {
			id = `${stem}-${suffix}`;
			targetPath = join(referencesDir, `${id}${extension}`);
			suffix += 1;
			continue;
		}
		try {
			await copyFile(sourcePath, targetPath, constants.COPYFILE_EXCL);
			break;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "EEXIST") {
				id = `${stem}-${suffix}`;
				targetPath = join(referencesDir, `${id}${extension}`);
				suffix += 1;
				continue;
			}
			throw describeFailure("copy reference image into the workspace", sourcePath, error);
		}
	}

	const reference: BlenderReference = {
		id,
		path: targetPath,
		sourcePath: options.url ? undefined : sourcePath,
		caption,
		// Explicit parts win: a manager that knows the parts does not need the
		// caption re-read, and passing them is how a brief written before the
		// caption habit existed still gets checked.
		parts:
			options.parts && options.parts.length > 0
				? [...new Set(options.parts.map(normalizePartName).filter((part) => part.length > 0))]
				: extractReferenceParts(caption),
		suggestedView: options.suggestedView?.trim() || undefined,
		sourceUrl: options.url,
		license: options.license?.trim() || undefined,
		credit: options.credit?.trim() || undefined,
		addedAt: nowIso(),
	};

	let references: BlenderReference[] = [];
	// Merge into the manifest on disk rather than writing back the snapshot read
	// at the top: a module run may have finished during the copy above, and its
	// claims would be clobbered.
	await updateManifest(getManifestPath(manifest.workspacePath), (current: BlenderWorkspaceManifest) => {
		current.references = [...(current.references ?? []), reference];
		references = current.references;
	});

	return {
		workspacePath: manifest.workspacePath,
		manifestPath: manifest.manifestPath,
		referencesDir,
		reference,
		references,
	};
	} finally {
		await cleanupDownloaded(downloaded);
	}
}
