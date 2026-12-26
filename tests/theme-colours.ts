/**
 * Reads the themes out of src/app.css (and, for the ones the component library ships, out of its
 * package) and works out the colours a page would be drawn with, so a test can say whether text can
 * be read in each theme. No browser: the two colour notations the themes use (hex and oklch) and the
 * one sum the stylesheet does (color-mix in oklab) are small enough to do here.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

type Rgb = [number, number, number]; // linear-light sRGB, 0..1

const root = (p: string) => fileURLToPath(new URL('../' + p, import.meta.url));

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const clamp = (c: number) => Math.min(1, Math.max(0, c));

function oklabToRgb([L, a, b]: Rgb): Rgb {
	const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
	const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
	const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
	return [
		clamp(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
		clamp(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
		clamp(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s)
	];
}

function rgbToOklab([r, g, b]: Rgb): Rgb {
	const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
	const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
	const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
	return [
		0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s,
		1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s,
		0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s
	];
}

/** A colour as the themes write it: `#rgb`, `#rrggbb` or `oklch(L C H)` with L as a number or %. */
export function parseColour(text: string): Rgb {
	const v = text.trim().toLowerCase();
	const hex = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/);
	if (hex) {
		const h = hex[1].length === 3 ? [...hex[1]].map((c) => c + c).join('') : hex[1];
		return [0, 2, 4].map((i) => toLinear(parseInt(h.slice(i, i + 2), 16) / 255)) as Rgb;
	}
	const ok = v.match(/^oklch\(\s*([\d.]+)(%?)\s+([\d.]+)\s+([\d.]+)(?:deg)?\s*\)$/);
	if (ok) {
		const L = Number(ok[1]) / (ok[2] ? 100 : 1);
		const C = Number(ok[3]);
		const H = (Number(ok[4]) * Math.PI) / 180;
		return oklabToRgb([L, C * Math.cos(H), C * Math.sin(H)]);
	}
	throw new Error(`a colour this test cannot read: ${text}`);
}

/** `color-mix(in oklab, a pct%, b)`. */
export function mix(a: Rgb, pct: number, b: Rgb): Rgb {
	const x = rgbToOklab(a);
	const y = rgbToOklab(b);
	const t = pct / 100;
	return oklabToRgb([0, 1, 2].map((i) => x[i] * t + y[i] * (1 - t)) as Rgb);
}

/** WCAG contrast ratio, 1 (the same) to 21 (black on white). */
export function contrast(a: Rgb, b: Rgb): number {
	const lum = ([r, g, bl]: Rgb) => 0.2126 * r + 0.7152 * g + 0.0722 * bl;
	const [hi, lo] = [lum(a), lum(b)].sort((p, q) => q - p);
	return (hi + 0.05) / (lo + 0.05);
}

const vars = (body: string): Record<string, string> =>
	Object.fromEntries(
		[...body.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/g)].map((m) => [
			m[1],
			m[2].trim()
		])
	);

export interface ReadThemes {
	/** The component library's own themes switched on in app.css. */
	shipped: string[];
	/** The themes written out in app.css. */
	written: string[];
	/** Every theme's values, by id: `--color-*` as written. */
	values: Record<string, Record<string, string>>;
}

export function readThemes(): ReadThemes {
	const css = readFileSync(root('src/app.css'), 'utf-8');
	const list = css.match(/@plugin\s+"daisyui"\s*\{\s*themes:\s*([^;]+);/);
	const shipped = (list?.[1] ?? '').split(',').map((s) => s.trim().split(/\s+/)[0]).filter(Boolean);
	const values: Record<string, Record<string, string>> = {};
	for (const id of shipped) {
		values[id] = vars(readFileSync(root(`node_modules/daisyui/theme/${id}.css`), 'utf-8'));
	}
	const written: string[] = [];
	for (const m of css.matchAll(/@plugin\s+"daisyui\/theme"\s*\{([^}]*)\}/g)) {
		const name = m[1].match(/name:\s*"([^"]+)"/)?.[1];
		if (!name) continue;
		written.push(name);
		values[name] = vars(m[1]);
	}
	// The four names of our own: the general rule first, then what a theme states for itself.
	const general = vars(css.match(/\n\[data-theme\]\s*\{([^}]*)\}/)?.[1] ?? '');
	const own: Record<string, Record<string, string>> = {};
	for (const m of css.matchAll(/\n\[data-theme="([^"]+)"\]\s*\{([^}]*)\}/g)) own[m[1]] = vars(m[2]);
	for (const id of Object.keys(values)) values[id] = { ...values[id], ...general, ...(own[id] ?? {}) };
	return { shipped, written, values };
}

/** One of a theme's colours, with `var()` and `color-mix(in oklab, …)` worked out. */
export function colourOf(theme: Record<string, string>, name: string, depth = 0): Rgb {
	const raw = theme[name];
	if (raw == null) throw new Error(`${name} is not set`);
	if (depth > 4) throw new Error(`${name} refers to itself`);
	const m = raw.match(/^color-mix\(in oklab,\s*var\((--[a-z0-9-]+)\)\s+([\d.]+)%,\s*var\((--[a-z0-9-]+)\)\s*\)$/);
	if (m) return mix(colourOf(theme, m[1], depth + 1), Number(m[2]), colourOf(theme, m[3], depth + 1));
	const ref = raw.match(/^var\((--[a-z0-9-]+)\)$/);
	if (ref) return colourOf(theme, ref[1], depth + 1);
	return parseColour(raw);
}
