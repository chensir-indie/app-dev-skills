import { loadDependency } from "./runtime.mjs";
import { backgroundColors } from "./portrait.mjs";
import { createHash } from "node:crypto";
const { PNG } = await loadDependency("pngjs");
export const sha256 = (data) => createHash("sha256").update(data).digest("hex");
export function inspectPNG(data, width, height, measureBackground = false) {
  const png = PNG.sync.read(data, { checkCRC: true });
  if (
    (width !== undefined && png.width !== width) ||
    (height !== undefined && png.height !== height)
  )
    throw new Error("PNG dimensions differ from expected matrix");
  let nonuniform = false;
  const first = [...png.data.subarray(0, 3)];
  for (let i = 0; i < png.data.length; i += 4) {
    if (png.data[i + 3] !== 255)
      throw new Error("PNG contains transparent pixels");
    if (!nonuniform && first.some((v, c) => png.data[i + c] !== v))
      nonuniform = true;
  }
  if (!nonuniform) throw new Error("PNG is uniform/blank");
  return { width: png.width, height: png.height, sha256: sha256(data),
    ...(measureBackground ? { backgroundColors: backgroundColors(png) } : {}) };
}

// Compare exactly the same rendered cover with only the headline ink hidden.
// This measures ink, including tall scripts and accents, rather than a line box.
export function firstHeadlineRow(data, hidden) {
  const a = PNG.sync.read(data), b = PNG.sync.read(hidden);
  if (a.width !== b.width || a.height !== b.height) throw new Error("Headline control dimensions differ");
  for (let y = 0; y < Math.ceil(a.height * .25); y++) {
    let changed = 0;
    for (let x = 0; x < a.width; x++) {
      const i = (y * a.width + x) * 4;
      if ([0,1,2].some(c => Math.abs(a.data[i+c] - b.data[i+c]) >= 24) && ++changed >= 3) return y;
    }
  }
  return null;
}
