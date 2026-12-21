import { describe, expect, it } from "vitest";
import { checkPlan, clearanceFromRules, parsePolygon, type PlanBoard, type PlanEdit } from "./planCheck.js";

const pad = (designator: string, net: string, x: number, y: number, extra = {}) => ({
  owner: "id-" + designator,
  designator,
  number: "1",
  net,
  layer: 1,
  x,
  y,
  rotation: 0,
  shape: ["RECT", 20, 40, 0],
  ...extra
});
const board = (extra: Partial<PlanBoard> = {}): PlanBoard => ({
  lines: [],
  vias: [],
  pads: [pad("R1", "A", 100, 100), pad("R2", "A", 300, 100), pad("R3", "B", 200, 100)],
  fills: [],
  keepouts: [],
  outline: [
    [
      [0, 0],
      [1000, 0],
      [1000, 1000],
      [0, 1000],
      [0, 0]
    ]
  ],
  pourNets: ["GND"],
  components: ["R1", "R2", "R3"].map((d, i) => ({
    id: "id-" + d,
    designator: d,
    x: [100, 300, 200][i],
    y: 100,
    rotation: 0
  })),
  ...extra
});
const track = (net: string, ...points: number[][]) =>
  points.slice(1).map((p, i) => ({ net, layer: 1, width: 10, x1: points[i][0], y1: points[i][1], x2: p[0], y2: p[1] }));
const edit = (extra: Partial<PlanEdit> = {}): PlanEdit => ({
  deleteLines: [],
  deleteVias: [],
  move: [],
  lines: [],
  vias: [],
  ...extra
});
const six = () => 6;

describe("checkPlan", () => {
  it("accepts a clean route and rejects one through a foreign pad", () => {
    const good = edit({ lines: track("A", [100, 100], [100, 160], [300, 160], [300, 100]) });
    expect(checkPlan(board(), good, six)).toMatchObject({ violationCount: 0, openNets: [], looseCopper: [] });
    const bad = checkPlan(board(), edit({ lines: track("A", [100, 100], [300, 100]) }), six);
    expect(bad.violations[0]).toMatchObject({ gap: 0, required: 6, layer: 1, x: 200, y: 100 });
    expect(bad.violations[0].between).toContain("R3.1");
  });

  it("measures the gap from copper edge to copper edge", () => {
    // The pad ends at y=120, the track edge is at 124.
    const res = checkPlan(board(), edit({ lines: track("A", [150, 129], [250, 129]) }), six);
    expect(res.violations).toHaveLength(1);
    expect(res.violations[0].gap).toBe(4);
  });

  it("finds open nets and loose copper, also after a deletion", () => {
    const res = checkPlan(board(), edit({ lines: track("A", [100, 100], [100, 200]) }), six);
    expect(res.openNets).toEqual([{ net: "A", groups: [["R1.1"], ["R2.1"]] }]);
    expect(checkPlan(board(), edit({ lines: track("A", [500, 500], [600, 500]) }), six).looseCopper).toHaveLength(1);
    const lines = track("A", [100, 100], [100, 160], [300, 160], [300, 100]).map((s, i) => ({ ...s, id: "t" + i }));
    expect(checkPlan(board({ lines }), edit({ deleteLines: ["t1"] }), six).openNets).toHaveLength(1);
  });

  it("joins layers only through a via", () => {
    const top = track("A", [100, 100], [100, 200]);
    const bottom = track("A", [100, 200], [300, 200]).map((s) => ({ ...s, layer: 2 }));
    const back = track("A", [300, 200], [300, 100]);
    const via = (x: number) => ({ net: "A", x, y: 200, hole: 12, diameter: 24 });
    const lines = [...top, ...bottom, ...back];
    expect(checkPlan(board(), edit({ lines }), six).openNets).toHaveLength(1);
    expect(checkPlan(board(), edit({ lines, vias: [via(100), via(300)] }), six).openNets).toHaveLength(0);
  });

  it("moves and turns the pads of a moved part", () => {
    const res = checkPlan(board(), edit({ move: [{ designator: "R3", x: 125, rotation: 90 }] }), six);
    // Turned by 90 degrees the pad is 40 wide: it reaches from 105 to 145 and overlaps R1, which ends at 110.
    expect(res.violations[0]).toMatchObject({ gap: 0, between: ["R1.1", "R3.1"] });
  });

  it("checks the board edge, copper fills and forbidden areas", () => {
    const area = (net: string) => ({
      net,
      layer: 1,
      polygon: [
        [400, 400],
        [600, 400],
        [600, 600],
        [400, 600]
      ] as Array<[number, number]>
    });
    const inside = edit({ lines: track("A", [450, 500], [550, 500]) });
    expect(checkPlan(board({ fills: [area("B")] }), inside, six).violations[0].between).toContain("fill B");
    expect(checkPlan(board({ keepouts: [area("")] }), inside, six).violations[0].between).toContain("keepout");
    expect(checkPlan(board(), edit({ lines: track("A", [8, 500], [8, 600]) }), six).violations[0].gap).toBe(3);
    const outside = checkPlan(board(), edit({ lines: track("A", [-50, 500], [-50, 600]) }), six);
    expect(outside.violations[0].between).toContain("outside the board");
  });
});

describe("clearanceFromRules", () => {
  it("reads the default table in either order and falls back when there is none", () => {
    const rule = (isSetDefault: boolean, k: number) => ({
      isSetDefault,
      unit: "mm",
      row: ["Track", "SMD Pad"],
      tables: { 1: { content: [[0.254 * k], [0.508 * k, 0.127 * k]] } }
    });
    const rules = { config: { Spacing: { "Safe Spacing": { a: rule(false, 9), b: rule(true, 1) } } } };
    const { clearance } = clearanceFromRules(rules);
    expect(clearance("Track", "SMD Pad")).toBeCloseTo(20);
    expect(clearance("SMD Pad", "Track")).toBeCloseTo(20);
    expect(clearance("Track", "Track")).toBeCloseTo(10);
    expect(clearanceFromRules(undefined).clearance("Track", "Via")).toBe(6);
  });
});

describe("parsePolygon", () => {
  it("reads straight contours and refuses curves", () => {
    expect(parsePolygon([0, 0, "L", 10, 0, 10, 10])).toEqual([
      [0, 0],
      [10, 0],
      [10, 10]
    ]);
    expect(parsePolygon([0, 0, "ARC", 90, 10, 0])).toBeUndefined();
    const circle = parsePolygon(["CIRCLE", 500, 500, 78]) ?? [];
    const fills = [{ net: "", layer: 12, polygon: circle }];
    const near = checkPlan(board({ fills }), edit({ lines: track("A", [400, 587], [600, 587]) }), six);
    expect(near.violations[0]).toMatchObject({ between: ["track A 400,587 - 600,587", "cut-out"] });
    expect(near.violations[0].gap).toBeCloseTo(3.8, 0);
  });
});
