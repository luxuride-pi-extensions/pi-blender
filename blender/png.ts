import { inflateSync } from "node:zlib";

/**
 * A minimal PNG reader: 1/2/4/8/16-bit, greyscale / RGB / palette, with tRNS.
 *
 * The only image this extension produces is a render, and a render is a PNG
 * written by Blender's own encoder. Pulling in an image library for that would
 * put a dependency between "the critic can count pixels" and an npm install,
 * so the subset that Blender emits is decoded here instead.
 *
 * Interlaced and JPEG/WebP inputs are refused by name rather than decoded
 * wrongly: a half-decoded image would report confident numbers for garbage.
 */

export interface DecodedImage {
	width: number;
	height: number;
	/** 4 bytes per pixel, RGBA, row-major, straight (non-premultiplied) alpha. */
	pixels: Buffer;
	bitDepth: number;
	colorType: number;
}

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const MAX_PNG_DIMENSION = 16_384;
const MAX_PNG_PIXELS = 64_000_000;

const CHANNELS_BY_COLOR_TYPE: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
const VALID_BIT_DEPTHS: Record<number, readonly number[]> = {
	0: [1, 2, 4, 8, 16],
	2: [8, 16],
	3: [1, 2, 4, 8],
	4: [8, 16],
	6: [8, 16],
};

/** 0 = greyscale, 2 = truecolour, 3 = indexed, 4 = grey+alpha, 6 = RGBA. */
const ALPHA_BY_COLOR_TYPE: Record<number, boolean> = { 0: false, 2: false, 3: true, 4: true, 6: true };

export function looksLikePng(buffer: Buffer): boolean {
	return buffer.length >= 8 && buffer.subarray(0, 8).equals(PNG_SIGNATURE);
}

function paethPredictor(a: number, b: number, c: number): number {
	const p = a + b - c;
	const pa = Math.abs(p - a);
	const pb = Math.abs(p - b);
	const pc = Math.abs(p - c);
	if (pa <= pb && pa <= pc) return a;
	return pb <= pc ? b : c;
}

function unfilter(raw: Buffer, stride: number, height: number, bytesPerPixel: number): Buffer {
	const expected = height * (1 + stride);
	if (raw.length < expected) {
		throw new Error(`PNG image data is truncated (expected at least ${expected} bytes, got ${raw.length}).`);
	}
	const out = Buffer.alloc(stride * height);
	let source = 0;
	for (let row = 0; row < height; row++) {
		const filter = raw[source++];
		const line = raw.subarray(source, source + stride);
		source += stride;
		const target = out.subarray(row * stride, row * stride + stride);
		const previous = row > 0 ? out.subarray((row - 1) * stride, row * stride) : null;
		for (let index = 0; index < stride; index++) {
			const rawByte = line[index] ?? 0;
			const left = index >= bytesPerPixel ? (target[index - bytesPerPixel] ?? 0) : 0;
			const up = previous ? (previous[index] ?? 0) : 0;
			const upLeft = previous && index >= bytesPerPixel ? (previous[index - bytesPerPixel] ?? 0) : 0;
			let value: number;
			switch (filter) {
				case 0:
					value = rawByte;
					break;
				case 1:
					value = rawByte + left;
					break;
				case 2:
					value = rawByte + up;
					break;
				case 3:
					value = rawByte + ((left + up) >> 1);
					break;
				case 4:
					value = rawByte + paethPredictor(left, up, upLeft);
					break;
				default:
					throw new Error(`PNG row ${row} uses unknown filter type ${filter}.`);
			}
			target[index] = value & 0xff;
		}
	}
	return out;
}

function rawSampleAt(row: Buffer, sampleIndex: number, bitDepth: number): number {
	if (bitDepth === 16) return row.readUInt16BE(sampleIndex * 2);
	if (bitDepth === 8) return row[sampleIndex] ?? 0;
	const perByte = 8 / bitDepth;
	const byte = row[Math.floor(sampleIndex / perByte)] ?? 0;
	const shift = 8 - bitDepth * ((sampleIndex % perByte) + 1);
	const maxValue = (1 << bitDepth) - 1;
	return (byte >> shift) & maxValue;
}

function sampleToByte(row: Buffer, sampleIndex: number, bitDepth: number): number {
	if (bitDepth === 16) return row[sampleIndex * 2] ?? 0;
	if (bitDepth === 8) return row[sampleIndex] ?? 0;
	const maxValue = (1 << bitDepth) - 1;
	return Math.round((rawSampleAt(row, sampleIndex, bitDepth) / maxValue) * 255);
}

export function decodePng(buffer: Buffer): DecodedImage {
	if (!looksLikePng(buffer)) {
		throw new Error("Not a PNG file (bad signature). Renders are PNG; a .jpg or .webp reference cannot be sampled.");
	}

	let offset = 8;
	let sawIhdr = false;
	let width = 0;
	let height = 0;
	let bitDepth = 8;
	let colorType = 2;
	let compression = 0;
	let filterMethod = 0;
	let interlace = 0;
	let palette: Buffer | undefined;
	let transparency: Buffer | undefined;
	const idatChunks: Buffer[] = [];

	while (offset + 8 <= buffer.length) {
		const length = buffer.readUInt32BE(offset);
		const type = buffer.toString("ascii", offset + 4, offset + 8);
		const start = offset + 8;
		const end = start + length;
		if (end + 4 > buffer.length) {
			throw new Error(`PNG chunk "${type}" claims ${length} bytes but the file ends first.`);
		}
		const body = buffer.subarray(start, end);

		if (type === "IHDR") {
			if (body.length !== 13) {
				throw new Error(`PNG IHDR chunk must be 13 bytes (got ${body.length}).`);
			}
			sawIhdr = true;
			width = body.readUInt32BE(0);
			height = body.readUInt32BE(4);
			bitDepth = body[8] ?? 8;
			colorType = body[9] ?? 2;
			compression = body[10] ?? 0;
			filterMethod = body[11] ?? 0;
			interlace = body[12] ?? 0;
		} else if (type === "PLTE") {
			palette = body;
		} else if (type === "tRNS") {
			transparency = body;
		} else if (type === "IDAT") {
			idatChunks.push(body);
		} else if (type === "IEND") {
			break;
		}
		offset = end + 4;
	}

	if (!sawIhdr || !width || !height) throw new Error("PNG has no valid IHDR chunk.");
	if (width > MAX_PNG_DIMENSION || height > MAX_PNG_DIMENSION || width * height > MAX_PNG_PIXELS) {
		throw new Error(`PNG dimensions ${width}x${height} exceed supported limits.`);
	}
	if (compression !== 0) throw new Error(`Unsupported PNG compression method ${compression}.`);
	if (filterMethod !== 0) throw new Error(`Unsupported PNG filter method ${filterMethod}.`);
	if (interlace !== 0) throw new Error("Interlaced PNG images are not supported; re-save the image non-interlaced.");
	const channels = CHANNELS_BY_COLOR_TYPE[colorType];
	if (!channels) throw new Error(`Unsupported PNG colour type ${colorType}.`);
	const allowedDepths = VALID_BIT_DEPTHS[colorType];
	if (!allowedDepths || !allowedDepths.includes(bitDepth)) {
		throw new Error(`Unsupported PNG bit depth ${bitDepth} for colour type ${colorType}.`);
	}
	if (colorType === 3 && !palette) throw new Error("Indexed PNG has no palette chunk.");
	if (idatChunks.length === 0) throw new Error("PNG has no image data.");

	const stride = Math.ceil((width * channels * bitDepth) / 8);
	const bytesPerPixel = Math.max(1, Math.ceil((channels * bitDepth) / 8));
	const expectedInflated = height * (1 + stride);
	const compressed = idatChunks.length === 1 ? idatChunks[0]! : Buffer.concat(idatChunks);
	const inflated = inflateSync(compressed, { maxOutputLength: expectedInflated });
	const raw = unfilter(inflated, stride, height, bytesPerPixel);
	const pixels = Buffer.alloc(width * height * 4);
	const hasAlpha = ALPHA_BY_COLOR_TYPE[colorType] === true;

	const greyKey = colorType === 0 && transparency && transparency.length >= 2 ? transparency.readUInt16BE(0) : null;
	const rgbKey =
		colorType === 2 && transparency && transparency.length >= 6
			? [transparency.readUInt16BE(0), transparency.readUInt16BE(2), transparency.readUInt16BE(4)]
			: null;

	for (let y = 0; y < height; y++) {
		const row = raw.subarray(y * stride, (y + 1) * stride);
		for (let x = 0; x < width; x++) {
			const base = (y * width + x) * 4;
			if (colorType === 3) {
				const entry = rawSampleAt(row, x, bitDepth);
				pixels[base] = palette?.[entry * 3] ?? 0;
				pixels[base + 1] = palette?.[entry * 3 + 1] ?? 0;
				pixels[base + 2] = palette?.[entry * 3 + 2] ?? 0;
				pixels[base + 3] = transparency?.[entry] ?? 255;
				continue;
			}
			const sampleBase = x * channels;
			if (channels <= 2) {
				const grey = sampleToByte(row, sampleBase, bitDepth);
				pixels[base] = grey;
				pixels[base + 1] = grey;
				pixels[base + 2] = grey;
				if (channels === 2) {
					pixels[base + 3] = sampleToByte(row, sampleBase + 1, bitDepth);
				} else if (greyKey !== null && rawSampleAt(row, sampleBase, bitDepth) === greyKey) {
					pixels[base + 3] = 0;
				} else {
					pixels[base + 3] = 255;
				}
				continue;
			}
			pixels[base] = sampleToByte(row, sampleBase, bitDepth);
			pixels[base + 1] = sampleToByte(row, sampleBase + 1, bitDepth);
			pixels[base + 2] = sampleToByte(row, sampleBase + 2, bitDepth);
			if (hasAlpha) {
				pixels[base + 3] = sampleToByte(row, sampleBase + 3, bitDepth);
			} else if (
				rgbKey !== null &&
				rawSampleAt(row, sampleBase, bitDepth) === rgbKey[0] &&
				rawSampleAt(row, sampleBase + 1, bitDepth) === rgbKey[1] &&
				rawSampleAt(row, sampleBase + 2, bitDepth) === rgbKey[2]
			) {
				pixels[base + 3] = 0;
			} else {
				pixels[base + 3] = 255;
			}
		}
	}

	return { width, height, pixels, bitDepth, colorType };
}
