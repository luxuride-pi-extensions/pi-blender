import { mkdir, readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { decodePng, looksLikePng, type DecodedImage } from "./png.js";
import type { ImageProbeOptions, ImageProbeResult } from "./types.js";
import { getIterationPaths, loadWorkspaceManifest } from "./workspace.js";

/**
 * Numeric measurement of a rendered image, so a visual verdict can be checked
 * rather than asserted.
 *
 * Everything here is arithmetic over decoded pixels: where the subject is, how
 * much of the frame it covers, what colour it is, how brightness is
 * distributed, and whether the silhouette edge is a boundary or a gradient. No
 * model, no render, no live bridge — the pixels are the whole input, which is
 * what lets a read-only role use it.
 *
 * The background colour is a parameter rather than something inferred, because
 * "the background" is a property of the shot (a white cyclorama, a dark world,
 * a film-transparent alpha) and inferring it from a corner pixel makes a light
 * background read as subject.
 */

const DEFAULT_GRID_SIDE = 8;
const MAX_GRID_SIDE = 32;
const ALPHA_CUTOFF = 8;

/** Perceived-luminance weights, so a luma grid matches what a critic sees. */
const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;

/**
 * How far a pixel may sit from the background colour and still count as background.
 *
 * The one copy of this number: the probe's own mask, the render's in-process
 * stats (`blender/render_scene.py` measures against the same 0.02) and the
 * silhouette split in `blender/silhouette.ts` all have to call the same pixels
 * subject, or the palette and the mask disagree about what the subject is and a
 * few code values of dither become the difference between two masks.
 */
export const DEFAULT_BACKDROP_TOLERANCE = 0.02;

const DEFAULT_PALETTE_LIMIT = 6;
const MAX_PALETTE_LIMIT = 16;
const PALETTE_SQUARE_TOLERANCE = 0.06;

/**
 * The foreground mask `findSubject` derives, exported because
 * `blender/silhouette.ts` measures shape from the same mask rather than growing
 * a second definition of "subject".
 */
export interface SubjectMask {
	mask: Uint8Array;
	pixels: number;
	transparentPixels: number;
	minX: number;
	maxX: number;
	minY: number;
	maxY: number;
	sumR: number;
	sumG: number;
	sumB: number;
}

export async function blenderImageProbe(options: ImageProbeOptions): Promise<ImageProbeResult> {
	const manifest = await loadWorkspaceManifest(options.cwd, options.workspace);
	const path = resolveImagePath(options.path, manifest.workspacePath);
	const { image, byteLength } = await readImage(path);

	const background = normalizeBackground(options.background);
	const grid = normalizeGrid(options.grid);
	const paletteLimit = normalizePaletteLimit(options.paletteLimit);
	const tolerance = normalizeTolerance(options.tolerance);
	const subject = findSubject(image, background, tolerance);

	const warnings: string[] = [];
	const total = image.width * image.height;
	if (subject.pixels === 0) {
		warnings.push(
			`No pixel differs from the background ${JSON.stringify(background)} by more than the tolerance, so every measurement is empty. The background colour is probably wrong for this image — read it from the render settings rather than re-probing with another guess.`,
		);
	}
	if (subject.transparentPixels > 0) {
		warnings.push(
			`${subject.transparentPixels} of ${total} pixels are transparent and were excluded from the subject mask. On a film-transparent render the alpha channel is the subject mask and the background colour is irrelevant.`,
		);
	}

	const rowRuns = runsOfOccupiedRows(image, subject.mask);
	const occupiedRows = rowRuns.reduce((sum, run) => sum + (run.to - run.from + 1), 0);

	const meanDivisor = subject.pixels > 0 ? subject.pixels : 1;
	const result: ImageProbeResult = {
		path,
		workspacePath: manifest.workspacePath,
		width: image.width,
		height: image.height,
		bitDepth: image.bitDepth,
		colorType: image.colorType,
		alphaPresent: subject.transparentPixels > 0,
		imageSizeBytes: byteLength,
		grid: { nx: grid.nx, ny: grid.ny },
		background,
		tolerance,
		subjectBounds:
			subject.pixels > 0 ? { x0: subject.minX, x1: subject.maxX, y0: subject.minY, y1: subject.maxY } : null,
		subjectPixelCount: subject.pixels,
		subjectCoverage: round(subject.pixels / total, 5),
		transparentPixels: subject.transparentPixels,
		meanColour: [round(subject.sumR / meanDivisor, 2), round(subject.sumG / meanDivisor, 2), round(subject.sumB / meanDivisor, 2)],
		lumaGrid: lumaGrid(image, subject.mask, grid),
		silhouette: {
			rowsOccupied: occupiedRows,
			rowCount: image.height,
			widestRow: rowRuns.reduce((widest, run) => Math.max(widest, run.maxWidth), 0),
			coverageByRow: rowRuns.map((run) => ({ from: run.from, to: run.to, maxWidth: run.maxWidth })),
		},
		edgeSharpness: measureEdgeSharpness(image, subject.mask),
		palette: dominantPalette(image, subject.mask, paletteLimit),
		exposure: measureExposure(image, subject.mask),
		warnings,
	};

	const { exposure } = result;
	// A single saturated channel is a coloured highlight, not a blown one:
	// only all three channels pinned at the same end hide material detail.
	const clippedHigh = round(exposure.clippedHigh.all * 100, 1);
	const clippedLow = round(exposure.clippedLow.all * 100, 1);
	const overClipped = round((clippedHigh + clippedLow) / 100, 4);
	const range = exposure.lumaPercentiles.p99 - exposure.lumaPercentiles.p1;
	// A uniformly white (or black) subject is flat because it is clipped, and
	// the clipped warning below says so. Calling that flat LIGHTING would tell
	// a critic to relight a legitimately white object.
	if (exposure.sampleCount > 0 && range < 0.05 && overClipped <= 0.02) {
		warnings.push(
			`The subject's luma spans only ${round(range, 3)} from p1 to p99. If the subject is not a single flat material, this is a flat-light render: a shadow, a highlight and a material change are all nearly the same value, so a critic cannot judge shape or material until the lighting changes.`,
		);
	}
	if (exposure.sampleCount > 0 && overClipped > 0.02) {
		warnings.push(
			`${round(overClipped * 100, 1)}% of the ${exposure.sampleCount} sampled subject pixels are clipped (${clippedHigh}% white on all channels, ${clippedLow}% black). If the subject is not itself pure white or black, this is an exposure or lighting problem and detail there cannot be judged from this render.`,
		);
	}

	const iteration = manifest.latestIteration > 0 ? manifest.latestIteration : 1;
	const { iterationDir } = getIterationPaths(manifest.workspacePath, iteration);
	await mkdir(iterationDir, { recursive: true });
	await writeFile(join(iterationDir, "image-probe.json"), JSON.stringify(result, null, 2), "utf-8");
	return result;
}

function resolveImagePath(path: string, workspacePath: string): string {
	return isAbsolute(path) ? path : resolve(workspacePath, path);
}

async function readImage(path: string): Promise<{ image: DecodedImage; byteLength: number }> {
	let buffer: Buffer;
	try {
		buffer = await readFile(path);
	} catch (error) {
		throw new Error(`Cannot read image ${path}: ${(error as Error).message}`);
	}
	if (!looksLikePng(buffer)) {
		throw new Error(`${path} is not a PNG. Only PNG can be sampled; re-render it, or convert it to .png first.`);
	}
	return { image: decodePng(buffer), byteLength: buffer.length };
}

function normalizeGrid(grid: [number, number] | undefined): { nx: number; ny: number } {
	const side = (value: number | undefined): number => {
		if (value === undefined || !Number.isFinite(value)) return DEFAULT_GRID_SIDE;
		return Math.min(MAX_GRID_SIDE, Math.max(1, Math.round(value)));
	};
	return { nx: side(grid?.[0]), ny: side(grid?.[1]) };
}

function normalizeBackground(background: [number, number, number] | undefined): [number, number, number] {
	if (!background) return [0, 0, 0];
	if (
		!Array.isArray(background) ||
		background.length !== 3 ||
		background.some((channel) => typeof channel !== "number" || !Number.isFinite(channel))
	) {
		throw new Error(`Invalid background color ${JSON.stringify(background)}; expected 3 finite numbers in [0, 1].`);
	}
	return [
		Math.max(0, Math.min(1, background[0])),
		Math.max(0, Math.min(1, background[1])),
		Math.max(0, Math.min(1, background[2])),
	];
}

function normalizeTolerance(tolerance: number | undefined): number {
	if (tolerance === undefined || !Number.isFinite(tolerance)) return DEFAULT_BACKDROP_TOLERANCE;
	return Math.max(0, Math.min(1, tolerance));
}

function normalizePaletteLimit(limit: number | undefined): number {
	if (limit === undefined || !Number.isFinite(limit)) return DEFAULT_PALETTE_LIMIT;
	return Math.min(MAX_PALETTE_LIMIT, Math.max(0, Math.round(limit)));
}

function hasTransparency(pixels: Uint8Array, count: number): boolean {
	for (let index = 0; index < count; index++) {
		if ((pixels[index * 4 + 3] ?? 255) <= ALPHA_CUTOFF) return true;
	}
	return false;
}

export function findSubject(image: DecodedImage, background: [number, number, number], tolerance: number): SubjectMask {
	const { width, height, pixels } = image;
	const mask = new Uint8Array(width * height);
	const backgroundR = background[0] * 255;
	const backgroundG = background[1] * 255;
	const backgroundB = background[2] * 255;
	// A film-transparent image states its own subject, and then alpha is the only
	// thing that decides: comparing colour as well would drop an opaque black
	// subject against a black backdrop, which is a normal render of a black object.
	const alphaDefinesSubject = hasTransparency(pixels, width * height);
	// Mean per-channel distance, so `tolerance` reads as "how far a pixel may
	// sit from the background and still count as background". A negative
	// threshold disables the comparison for every pixel, which is how alpha wins.
	const threshold = alphaDefinesSubject ? -1 : tolerance * 255;

	let pixels_found = 0;
	let transparent = 0;
	let minX = width;
	let maxX = -1;
	let minY = height;
	let maxY = -1;
	let sumR = 0;
	let sumG = 0;
	let sumB = 0;

	for (let index = 0; index < width * height; index++) {
		const base = index * 4;
		const r = pixels[base] ?? 0;
		const g = pixels[base + 1] ?? 0;
		const b = pixels[base + 2] ?? 0;
		const a = pixels[base + 3] ?? 255;
		if (a <= ALPHA_CUTOFF) {
			transparent++;
			continue;
		}
		const distance = (Math.abs(r - backgroundR) + Math.abs(g - backgroundG) + Math.abs(b - backgroundB)) / 3;
		if (distance <= threshold) continue;

		mask[index] = 1;
		pixels_found++;
		sumR += r;
		sumG += g;
		sumB += b;
		const x = index % width;
		const y = (index - x) / width;
		if (x < minX) minX = x;
		if (x > maxX) maxX = x;
		if (y < minY) minY = y;
		if (y > maxY) maxY = y;
	}

	return { mask, pixels: pixels_found, transparentPixels: transparent, minX, maxX, minY, maxY, sumR, sumG, sumB };
}

function lumaOf(image: DecodedImage, pixelIndex: number): number {
	const base = pixelIndex * 4;
	const r = image.pixels[base] ?? 0;
	const g = image.pixels[base + 1] ?? 0;
	const b = image.pixels[base + 2] ?? 0;
	return LUMA_R * r + LUMA_G * g + LUMA_B * b;
}

function runsOfOccupiedRows(image: DecodedImage, mask: Uint8Array): { from: number; to: number; maxWidth: number }[] {
	const runs: { from: number; to: number; maxWidth: number }[] = [];
	let start: number | null = null;
	let maxWidth = 0;
	for (let y = 0; y <= image.height; y++) {
		let count = 0;
		if (y < image.height) {
			const offset = y * image.width;
			for (let x = 0; x < image.width; x++) {
				if (mask[offset + x]) count++;
			}
		}
		if (count > 0) {
			if (start === null) start = y;
			if (count > maxWidth) maxWidth = count;
			continue;
		}
		if (start !== null) {
			runs.push({ from: start, to: y - 1, maxWidth });
			start = null;
			maxWidth = 0;
		}
	}
	return runs;
}

/**
 * Exposure over the subject, on a bounded deterministic sample.
 *
 * Whole-image clipping fractions would count the backdrop: a white cyclorama
 * is 100% clipped and says nothing about the subject. Sampling keeps a 4K
 * render linear-ish while still letting the result say it sampled.
 */
function measureExposure(image: DecodedImage, mask: Uint8Array): {
	sampled: boolean;
	sampleCount: number;
	clippedHigh: { r: number; g: number; b: number; any: number; all: number };
	clippedLow: { r: number; g: number; b: number; any: number; all: number };
	lumaPercentiles: { p1: number; p50: number; p99: number };
} {
	const subjectCount = mask.reduce((sum, value) => sum + value, 0);
	const stride = Math.max(1, Math.floor(subjectCount / 8192));
	let seen = 0;
	let sampledPixels = 0;
	let highR = 0;
	let highG = 0;
	let highB = 0;
	let highAny = 0;
	let highAll = 0;
	let lowR = 0;
	let lowG = 0;
	let lowB = 0;
	let lowAny = 0;
	let lowAll = 0;
	const lumas: number[] = [];

	for (let index = 0; index < mask.length; index++) {
		if (!mask[index]) continue;
		seen++;
		if (seen % stride !== 0) continue;
		const base = index * 4;
		const r = image.pixels[base] ?? 0;
		const g = image.pixels[base + 1] ?? 0;
		const b = image.pixels[base + 2] ?? 0;
		sampledPixels++;
		if (r >= 255) highR++;
		if (g >= 255) highG++;
		if (b >= 255) highB++;
		if (r >= 255 || g >= 255 || b >= 255) highAny++;
		if (r >= 255 && g >= 255 && b >= 255) highAll++;
		if (r <= 0) lowR++;
		if (g <= 0) lowG++;
		if (b <= 0) lowB++;
		if (r <= 0 || g <= 0 || b <= 0) lowAny++;
		if (r <= 0 && g <= 0 && b <= 0) lowAll++;
		lumas.push((LUMA_R * r + LUMA_G * g + LUMA_B * b) / 255);
	}

	lumas.sort((a, b) => a - b);
	const at = (fraction: number): number => {
		if (lumas.length === 0) return 0;
		const index = Math.min(lumas.length - 1, Math.max(0, Math.round((lumas.length - 1) * fraction)));
		return round(lumas[index] ?? 0, 4);
	};
	const divisor = sampledPixels > 0 ? sampledPixels : 1;
	return {
		sampled: stride > 1,
		sampleCount: sampledPixels,
		clippedHigh: { r: round(highR / divisor, 5), g: round(highG / divisor, 5), b: round(highB / divisor, 5), any: round(highAny / divisor, 5), all: round(highAll / divisor, 5) },
		clippedLow: { r: round(lowR / divisor, 5), g: round(lowG / divisor, 5), b: round(lowB / divisor, 5), any: round(lowAny / divisor, 5), all: round(lowAll / divisor, 5) },
		lumaPercentiles: { p1: at(0.01), p50: at(0.5), p99: at(0.99) },
	};
}

function lumaGrid(image: DecodedImage, mask: Uint8Array, grid: { nx: number; ny: number }): (number | null)[][] {
	const cells: number[][] = Array.from({ length: grid.ny }, () => new Array<number>(grid.nx).fill(0));
	const counts: number[][] = Array.from({ length: grid.ny }, () => new Array<number>(grid.nx).fill(0));

	for (let y = 0; y < image.height; y++) {
		const cellY = Math.min(grid.ny - 1, Math.floor((y * grid.ny) / image.height));
		const offset = y * image.width;
		for (let x = 0; x < image.width; x++) {
			if (!mask[offset + x]) continue;
			const cellX = Math.min(grid.nx - 1, Math.floor((x * grid.nx) / image.width));
			const base = (offset + x) * 4;
			const r = image.pixels[base] ?? 0;
			const g = image.pixels[base + 1] ?? 0;
			const b = image.pixels[base + 2] ?? 0;
			const row = cells[cellY];
			const rowCounts = counts[cellY];
			if (!row || !rowCounts) continue;
			row[cellX] = (row[cellX] ?? 0) + (LUMA_R * r + LUMA_G * g + LUMA_B * b) / 255;			rowCounts[cellX] = (rowCounts[cellX] ?? 0) + 1;
		}
	}

	return cells.map((row, y) =>
		row.map((sum, x) => {
			const count = counts[y]?.[x] ?? 0;
			return count > 0 ? round(sum / count, 4) : null;
		}),
	);
}

/**
 * Mean contrast across a subject/background boundary, 0..1.
 *
 * Only the pixels that straddle the silhouette count: a step between two
 * interior pixels says nothing about an edge, and averaging those in would
 * report a hard-edged subject as blurry simply because most of it is
 * interior. A hard boundary reads near 1.0, a ten-pixel ramp near 0.1, and a
 * subject that matches its own background has no boundary and no score.
 */
function measureEdgeSharpness(image: DecodedImage, mask: Uint8Array): number | null {
	let total = 0;
	let crossings = 0;
	for (let y = 0; y < image.height; y++) {
		const offset = y * image.width;
		for (let x = 0; x < image.width - 1; x++) {
			const here = mask[offset + x];
			const next = mask[offset + x + 1];
			if (here === next) continue;
			if ((image.pixels[(offset + x) * 4 + 3] ?? 255) <= ALPHA_CUTOFF) continue;
			if ((image.pixels[(offset + x + 1) * 4 + 3] ?? 255) <= ALPHA_CUTOFF) continue;
			total += Math.abs(lumaOf(image, offset + x) - lumaOf(image, offset + x + 1)) / 255;
			crossings++;
		}
	}
	return crossings === 0 ? null : round(total / crossings, 5);
}

function dominantPalette(image: DecodedImage, mask: Uint8Array, limit: number): { hex: string; fraction: number }[] {
	if (limit === 0) return [];
	const buckets = new Map<number, number>();
	let subjectPixels = 0;
	for (let index = 0; index < mask.length; index++) {
		if (!mask[index]) continue;
		const base = index * 4;
		const r = Math.round(((image.pixels[base] ?? 0) / 255) * 15);
		const g = Math.round(((image.pixels[base + 1] ?? 0) / 255) * 15);
		const b = Math.round(((image.pixels[base + 2] ?? 0) / 255) * 15);
		const key = (r << 8) | (g << 4) | b;
		buckets.set(key, (buckets.get(key) ?? 0) + 1);
		subjectPixels++;
	}
	const divisor = subjectPixels > 0 ? subjectPixels : 1;
	const step = 255 / 15;
	return [...buckets.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, limit)
		.map(([key, count]) => ({
			hex: toHex(Math.round(((key >> 8) & 15) * step), Math.round(((key >> 4) & 15) * step), Math.round((key & 15) * step)),
			fraction: round(count / divisor, 4),
		}));
}

function toHex(r: number, g: number, b: number): string {
	const channel = (value: number): string => Math.max(0, Math.min(255, Math.round(value))).toString(16).padStart(2, "0");
	return `#${channel(r)}${channel(g)}${channel(b)}`;
}

function round(value: number, digits: number): number {
	const factor = 10 ** digits;
	return Math.round(value * factor) / factor;
}
