// Convert the "bitCaster" wordmark to outline paths, so that it looks the same
// without the font. Run it again only when the wordmark changes:
//
//   node brand/wordmark.mjs <Inter Bold font file (.woff or .ttf)>
//
// It writes wordmark.svg next to itself. build.py reads that file.
// The font parser comes from the docs site dependencies (npm ci in bitCaster-doc).
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";

const require = createRequire(new URL("../bitCaster-doc/package.json", import.meta.url));
const { create } = await import(require.resolve("fontkitten"));

const WORD = "bitCaster";
// One unit is 1/100 em. The baseline is y = 0.
const FONT_SIZE = 100;
// The tracking of the app wordmark: -0.01 em.
const TRACKING_EM = -0.01;
// The font parser does no layout. These are the kerning values (font units) of
// the pairs of WORD in Inter Bold, as Chromium applies them. No other pair kerns.
const KERNING = { te: -20 };

const font = create(readFileSync(process.argv[2]));
if (font.postscriptName !== "Inter-Bold") throw new Error(`expected Inter-Bold, got ${font.postscriptName}`);
const scale = FONT_SIZE / font.unitsPerEm;
const round = (value) => Math.round(value * 100) / 100;

let x = 0;
let top = 0;
let bottom = 0;
let left = Infinity;
let right = 0;
const parts = [];
const glyphs = font.glyphsForString(WORD);
glyphs.forEach((glyph, index) => {
  const outline = glyph.path.scale(scale, -scale).translate(x, 0);
  parts.push(
    outline.commands
      .map(({ command, args }) => {
        const letter = { moveTo: "M", lineTo: "L", quadraticCurveTo: "Q", bezierCurveTo: "C", closePath: "Z" }[command];
        return letter + args.map(round).join(" ");
      })
      .join(""),
  );
  top = Math.max(top, glyph.bbox.maxY * scale);
  bottom = Math.max(bottom, -glyph.bbox.minY * scale);
  left = Math.min(left, x + glyph.bbox.minX * scale);
  right = Math.max(right, x + glyph.bbox.maxX * scale);
  const pair = WORD.slice(index, index + 2);
  x += (glyph.advanceWidth + (KERNING[pair] ?? 0)) * scale + (index < glyphs.length - 1 ? TRACKING_EM * FONT_SIZE : 0);
});

// The view box holds the ink only, with the overshoot below the baseline.
const minX = Math.floor(left);
const width = Math.ceil(right) - minX;
const ascent = Math.ceil(top);
const descent = Math.ceil(bottom);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${minX} ${-ascent} ${width} ${ascent + descent}"><path d="${parts.join("")}" fill="#0f172a"/></svg>\n`;
writeFileSync(new URL("wordmark.svg", import.meta.url), svg);
console.log(`wordmark.svg: ${width} x ${ascent + descent}`);
