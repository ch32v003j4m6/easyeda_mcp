import { isRecord } from "../helpers.js";

const MIL_PER_MM = 1000 / 25.4;

function read(pad: unknown, getter: string, field: string): unknown {
  if (!isRecord(pad)) return undefined;
  const fn = pad[getter];
  return typeof fn === "function" ? fn.call(pad) : pad[field];
}

/**
 * Reads the shape of a pad in mil.
 *
 * EasyEDA Pro 4.1 reports the width of a round or oval through-hole pad in mm and everything else in mil:
 * ["OVAL", 1.2, 70.9] for a pad of 47.2 x 70.9 mil. No pad is narrower than its own hole, so a width below
 * the smaller side of the hole is that case. A version that reports mil is left alone.
 */
export function readPadShape(pad: unknown): { shape: unknown[] | undefined; corrected: boolean } {
  const shape = read(pad, "getState_Pad", "pad");
  if (!Array.isArray(shape)) return { shape: undefined, corrected: false };
  const width = shape[1];
  if ((shape[0] !== "OVAL" && shape[0] !== "ELLIPSE") || typeof width !== "number") return { shape, corrected: false };
  const hole = read(pad, "getState_Hole", "hole");
  const sizes = Array.isArray(hole) ? hole.slice(1).filter((n): n is number => typeof n === "number" && n > 0) : [];
  if (sizes.length === 0 || width <= 0 || width >= Math.min(...sizes)) return { shape, corrected: false };
  return {
    shape: [shape[0], Math.round(width * MIL_PER_MM * 1000) / 1000, ...shape.slice(2)],
    corrected: true
  };
}

/** True when both shapes are the same within the rounding of the EasyEDA getters. */
export function samePadShape(a: unknown[] | undefined, b: unknown[] | undefined): boolean {
  if (!a || !b) return a === b;
  return (
    a.length === b.length &&
    a.every((value, i) => {
      const other = b[i];
      if (typeof value !== "number" || typeof other !== "number")
        return JSON.stringify(value) === JSON.stringify(other);
      return Math.abs(value - other) <= Math.max(0.2, Math.abs(value) * 0.01);
    })
  );
}
