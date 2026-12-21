import { describe, expect, it } from "vitest";
import { readPadShape, samePadShape } from "./padShape.js";

const pad = (shape: unknown, hole: unknown = null) => ({ getState_Pad: () => shape, getState_Hole: () => hole });

describe("readPadShape", () => {
  it("converts the width of round and oval through-hole pads from mm to mil", () => {
    expect(readPadShape(pad(["OVAL", 1.2, 70.9], ["SLOT", 31.496, 55.118]))).toEqual({
      shape: ["OVAL", 47.244, 70.9],
      corrected: true
    });
    expect(readPadShape(pad(["ELLIPSE", 1.575, 62], ["ROUND", 40])).shape).toEqual(["ELLIPSE", 62.008, 62]);
  });

  it("leaves pads that are already in mil alone", () => {
    for (const [shape, hole] of [
      [["OVAL", 22.6, 80.2], null],
      [
        ["OVAL", 47.244, 70.866],
        ["SLOT", 31.496, 55.118]
      ],
      [
        ["ELLIPSE", 118.11, 118.11],
        ["ROUND", 118.11]
      ],
      [
        ["RECT", 62, 62, 0],
        ["ROUND", 40]
      ]
    ]) {
      expect(readPadShape(pad(shape, hole))).toEqual({ shape, corrected: false });
    }
  });

  it("reads plain objects and tolerates a missing shape", () => {
    expect(readPadShape({ pad: ["OVAL", 1.2, 70.9], hole: ["SLOT", 31.5, 55.1] }).corrected).toBe(true);
    expect(readPadShape({})).toEqual({ shape: undefined, corrected: false });
    expect(readPadShape(undefined)).toEqual({ shape: undefined, corrected: false });
  });
});

describe("samePadShape", () => {
  it("allows for getter rounding but not for a changed size", () => {
    expect(samePadShape(["OVAL", 47.244, 70.866], ["OVAL", 47.244, 70.9])).toBe(true);
    expect(samePadShape(["OVAL", 47.244, 70.9], ["OVAL", 1.181, 70.9])).toBe(false);
    expect(samePadShape(undefined, undefined)).toBe(true);
    expect(samePadShape(["RECT", 1, 2, 0], undefined)).toBe(false);
  });
});
