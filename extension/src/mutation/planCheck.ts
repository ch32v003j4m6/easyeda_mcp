import type { LineItem, MoveItem, ViaItem } from "./boardEdit.js";

/**
 * Local fork: checks a boardEdit plan against the board before anything is written.
 * Pure geometry in mil. It covers the default "Safe Spacing" rule of the board; net rules, holes and text are
 * left to the DRC that runs after the edit.
 */
export type Point = [number, number];
export type ShapeKind =
  "Track" | "SMD Pad" | "TH Pad" | "Via" | "Fill Region/Teardrop" | "Slot Region" | "Board Outline";
export interface PadItem {
  /** Id of the component the pad belongs to, when it has one. */
  owner?: string;
  designator?: string;
  number: string;
  net: string;
  /** 12 means every copper layer. */
  layer: number;
  x: number;
  y: number;
  rotation: number;
  /** ["RECT", w, h, r], ["OVAL", w, h], ["ELLIPSE", w, h] ... as EasyEDA gives it. */
  shape: unknown[];
}
export interface AreaItem {
  net: string;
  layer: number;
  polygon: Point[];
}
export interface PlanBoard {
  lines: LineItem[];
  vias: ViaItem[];
  pads: PadItem[];
  fills: AreaItem[];
  /** Areas where tracks are forbidden. */
  keepouts: AreaItem[];
  outline: Point[][];
  /** Nets joined by a copper pour; their connections cannot be judged from tracks alone. */
  pourNets: string[];
  components: Array<{ id: string; designator: string; x: number; y: number; rotation: number }>;
}
export interface PlanEdit {
  deleteLines: string[];
  deleteVias: string[];
  move: MoveItem[];
  lines: LineItem[];
  vias: ViaItem[];
}
export type Clearance = (a: ShapeKind, b: ShapeKind) => number;
export interface PlanReport {
  violations: Array<{ between: [string, string]; gap: number; required: number; layer: number; x: number; y: number }>;
  violationCount: number;
  openNets: Array<{ net: string; groups: string[][] }>;
  looseCopper: string[];
  unchecked: string[];
}

interface Shape {
  kind: ShapeKind;
  net: string;
  layer: number;
  label: string;
  fresh: boolean;
  owner?: string;
  pad?: string;
  points: Point[];
  closed: boolean;
  radius: number;
  box: [number, number, number, number];
}

const ALL_LAYERS = 12;
const TOUCH = 0.05;

function shape(base: Omit<Shape, "box">): Shape {
  const xs = base.points.map((p) => p[0]);
  const ys = base.points.map((p) => p[1]);
  const r = base.radius;
  return { ...base, box: [Math.min(...xs) - r, Math.min(...ys) - r, Math.max(...xs) + r, Math.max(...ys) + r] };
}

function pointSegment(p: Point, a: Point, b: Point): number {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const len = dx * dx + dy * dy;
  const t = len > 0 ? Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / len)) : 0;
  return Math.hypot(p[0] - a[0] - t * dx, p[1] - a[1] - t * dy);
}

const cross = (o: Point, a: Point, b: Point) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);

function segmentGap(a: Point, b: Point, c: Point, d: Point): number {
  if (cross(a, b, c) * cross(a, b, d) < 0 && cross(c, d, a) * cross(c, d, b) < 0) return 0;
  return Math.min(pointSegment(a, c, d), pointSegment(b, c, d), pointSegment(c, a, b), pointSegment(d, a, b));
}

export function insidePolygon(p: Point, polygon: Point[]): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const [xi, yi] = polygon[i];
    const [xj, yj] = polygon[j];
    if (yi > p[1] !== yj > p[1] && p[0] < ((xj - xi) * (p[1] - yi)) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}

function edges(s: Shape): Array<[Point, Point]> {
  if (s.points.length === 1) return [[s.points[0], s.points[0]]];
  const out: Array<[Point, Point]> = [];
  for (let i = 1; i < s.points.length; i++) out.push([s.points[i - 1], s.points[i]]);
  if (s.closed) out.push([s.points[s.points.length - 1], s.points[0]]);
  return out;
}

function gap(a: Shape, b: Shape): number {
  if (a.closed && insidePolygon(b.points[0], a.points)) return 0;
  if (b.closed && insidePolygon(a.points[0], b.points)) return 0;
  let min = Infinity;
  for (const [p, q] of edges(a)) for (const [r, s] of edges(b)) min = Math.min(min, segmentGap(p, q, r, s));
  return Math.max(0, min - a.radius - b.radius);
}

function boxesApart(a: Shape, b: Shape, margin: number): boolean {
  return (
    a.box[0] - margin > b.box[2] ||
    b.box[0] - margin > a.box[2] ||
    a.box[1] - margin > b.box[3] ||
    b.box[1] - margin > a.box[3]
  );
}

function rotate(x: number, y: number, degrees: number): Point {
  const a = (degrees * Math.PI) / 180;
  return [x * Math.cos(a) - y * Math.sin(a), x * Math.sin(a) + y * Math.cos(a)];
}

function padShape(pad: PadItem, fresh: boolean): Shape | undefined {
  const [type, w, h] = pad.shape as [string, number, number];
  if (typeof w !== "number" || typeof h !== "number") return undefined;
  const at = (dx: number, dy: number): Point => {
    const [x, y] = rotate(dx, dy, pad.rotation);
    return [pad.x + x, pad.y + y];
  };
  const name = (pad.designator ? pad.designator + "." : "pad ") + pad.number;
  const base = {
    kind: (pad.layer === ALL_LAYERS ? "TH Pad" : "SMD Pad") as ShapeKind,
    net: pad.net,
    layer: pad.layer,
    label: name,
    pad: name,
    owner: pad.owner,
    fresh
  };
  if (type === "OVAL" || (type === "ELLIPSE" && w === h)) {
    const half = Math.abs(w - h) / 2;
    const points = half === 0 ? [at(0, 0)] : w > h ? [at(-half, 0), at(half, 0)] : [at(0, -half), at(0, half)];
    return shape({ ...base, points, closed: false, radius: Math.min(w, h) / 2 });
  }
  if (type === "RECT" || type === "ELLIPSE") {
    const points = [at(-w / 2, -h / 2), at(w / 2, -h / 2), at(w / 2, h / 2), at(-w / 2, h / 2)];
    return shape({ ...base, points, closed: true, radius: 0 });
  }
  return undefined;
}

const lineShape = (s: LineItem, fresh: boolean): Shape =>
  shape({
    kind: "Track",
    net: s.net,
    layer: s.layer,
    label: "track " + s.net + " " + s.x1 + "," + s.y1 + " - " + s.x2 + "," + s.y2,
    fresh,
    points: [
      [s.x1, s.y1],
      [s.x2, s.y2]
    ],
    closed: false,
    radius: s.width / 2
  });

const viaShape = (v: ViaItem, fresh: boolean): Shape =>
  shape({
    kind: "Via",
    net: v.net,
    layer: ALL_LAYERS,
    label: "via " + v.net + " " + v.x + "," + v.y,
    fresh,
    points: [[v.x, v.y]],
    closed: false,
    radius: v.diameter / 2
  });

const isCopper = (layer: number) => layer === 1 || layer === 2 || layer === ALL_LAYERS || (layer >= 15 && layer <= 46);
const sharesLayer = (a: Shape, b: Shape) => a.layer === b.layer || a.layer === ALL_LAYERS || b.layer === ALL_LAYERS;

export function checkPlan(board: PlanBoard, edit: PlanEdit, clearance: Clearance): PlanReport {
  const dropLines = new Set(edit.deleteLines);
  const dropVias = new Set(edit.deleteVias);
  const moves = new Map(edit.move.map((m) => [m.designator, m]));
  const components = new Map(board.components.map((c) => [c.id, c]));
  const unchecked: string[] = [];
  const touched = new Set<string>([...edit.lines, ...edit.vias].map((item) => item.net));
  const items: Shape[] = [];

  for (const s of board.lines) {
    if (!isCopper(s.layer)) continue;
    if (dropLines.has(s.id as string)) touched.add(s.net);
    else items.push(lineShape(s, false));
  }
  for (const v of board.vias) {
    if (dropVias.has(v.id as string)) touched.add(v.net);
    else items.push(viaShape(v, false));
  }
  for (const s of edit.lines) if (isCopper(s.layer)) items.push(lineShape(s, true));
  for (const v of edit.vias) items.push(viaShape(v, true));
  for (const pad of board.pads) {
    const part = pad.owner ? components.get(pad.owner) : undefined;
    const move = part ? moves.get(part.designator) : undefined;
    let placed = pad;
    if (part && move) {
      const turn = (move.rotation ?? part.rotation) - part.rotation;
      const [dx, dy] = rotate(pad.x - part.x, pad.y - part.y, turn);
      placed = { ...pad, x: (move.x ?? part.x) + dx, y: (move.y ?? part.y) + dy, rotation: pad.rotation + turn };
      touched.add(pad.net);
    }
    const made = padShape(placed, Boolean(move));
    if (made) items.push(made);
    else unchecked.push((pad.designator ?? "pad") + "." + pad.number + " has an unsupported shape");
  }
  for (const fill of board.fills) {
    if (!isCopper(fill.layer)) continue;
    // A fill on all layers is a cut-out, for example a mounting hole.
    const slot = fill.layer === ALL_LAYERS;
    items.push(
      shape({
        kind: slot ? "Slot Region" : "Fill Region/Teardrop",
        net: fill.net,
        layer: fill.layer,
        label: slot ? "cut-out" : "fill " + fill.net,
        fresh: false,
        points: fill.polygon,
        closed: true,
        radius: 0
      })
    );
  }

  const violations: PlanReport["violations"] = [];
  const parent = items.map((_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]];
    return i;
  };
  const report = (a: Shape, b: { label: string; box: Shape["box"] }, distance: number, required: number) =>
    violations.push({
      between: [a.label, b.label],
      gap: Math.round(distance * 100) / 100,
      required: Math.round(required * 100) / 100,
      layer: a.layer,
      x: Math.round((Math.max(a.box[0], b.box[0]) + Math.min(a.box[2], b.box[2])) / 2),
      y: Math.round((Math.max(a.box[1], b.box[1]) + Math.min(a.box[3], b.box[3])) / 2)
    });

  for (let i = 0; i < items.length; i++) {
    const a = items[i];
    for (let j = i + 1; j < items.length; j++) {
      const b = items[j];
      const same = a.net !== "" && a.net === b.net;
      if (same ? !touched.has(a.net) : !a.fresh && !b.fresh) continue;
      if (!sharesLayer(a, b) || (a.pad && b.pad && a.owner && a.owner === b.owner && !same)) continue;
      const required = same ? TOUCH : clearance(a.kind, b.kind);
      if (boxesApart(a, b, required)) continue;
      const distance = gap(a, b);
      if (same) {
        if (distance <= TOUCH) parent[root(i)] = root(j);
      } else if (distance < required - 0.05) {
        report(a, b, distance, required);
      }
    }
  }

  const frame = board.outline.map((points) =>
    shape({
      kind: "Board Outline",
      net: "",
      layer: ALL_LAYERS,
      label: "board outline",
      fresh: false,
      points,
      closed: false,
      radius: 0
    })
  );
  const border = board.outline.length === 1 && board.outline[0].length > 3 ? board.outline[0] : undefined;
  const banned = board.keepouts.map((k) =>
    shape({
      kind: "Fill Region/Teardrop",
      net: "",
      layer: k.layer,
      label: "keepout",
      fresh: false,
      points: k.polygon,
      closed: true,
      radius: 0
    })
  );
  for (const a of items) {
    if (!a.fresh || a.pad) continue;
    const required = clearance(a.kind, "Board Outline");
    if (border && !a.points.every((p) => insidePolygon(p, border)))
      report(a, { label: "outside the board", box: a.box }, 0, required);
    else {
      for (const f of frame) {
        const distance = gap(a, f);
        if (distance < required - 0.05) report(a, f, distance, required);
      }
    }
    for (const k of banned) if (sharesLayer(a, k) && !boxesApart(a, k, 0) && gap(a, k) <= 0) report(a, k, 0, 0);
  }

  const openNets: PlanReport["openNets"] = [];
  const looseCopper: string[] = [];
  const poured = new Set(board.pourNets);
  for (const net of Array.from(touched).sort()) {
    if (!net || poured.has(net)) continue;
    const groups = new Map<number, Shape[]>();
    items.forEach((item, i) => {
      if (item.net === net) groups.set(root(i), [...(groups.get(root(i)) ?? []), item]);
    });
    const withPads = Array.from(groups.values())
      .map((g) => g.filter((s) => s.pad).map((s) => s.pad as string))
      .filter((g) => g.length > 0);
    if (withPads.length > 1) openNets.push({ net, groups: withPads.map((g) => g.slice(0, 12)) });
    for (const g of groups.values()) if (!g.some((s) => s.pad)) looseCopper.push(g[0].label);
  }
  violations.sort((p, q) => p.gap - q.gap);
  return { violations: violations.slice(0, 50), violationCount: violations.length, openNets, looseCopper, unchecked };
}

/** Turns the default "Safe Spacing" table (lower triangle, rows and columns named) into a lookup in mil. */
export function clearanceFromRules(rules: unknown, fallback = 6): { clearance: Clearance; source: string } {
  const group = (rules as any)?.config?.Spacing?.["Safe Spacing"];
  const rule: any = group && Object.values(group).find((r: any) => r?.isSetDefault);
  const names: string[] = Array.isArray(rule?.row) ? rule.row : [];
  const tables: number[][][] = rule?.tables ? Object.values(rule.tables).map((t: any) => t?.content) : [];
  const scale = ({ mm: 1 / 0.0254, mil: 1, inch: 1000, cm: 10 / 0.0254 } as Record<string, number>)[String(rule?.unit)];
  if (names.length === 0 || tables.length === 0 || !scale) {
    return { clearance: () => fallback, source: "rules not readable, " + fallback + " mil used" };
  }
  return {
    clearance: (a, b) => {
      const i = names.indexOf(a);
      const j = names.indexOf(b);
      const values = tables.map((t) => t?.[Math.max(i, j)]?.[Math.min(i, j)]).filter((v) => typeof v === "number");
      return values.length > 0 ? Math.max(...values) * scale : fallback;
    },
    source: "default Safe Spacing rule"
  };
}

/** Reads an EasyEDA polygon source: a straight contour or a circle. Other curves cannot be checked. */
export function parsePolygon(source: unknown): Point[] | undefined {
  if (!Array.isArray(source)) return undefined;
  if (Array.isArray(source[0])) return source.length === 1 ? parsePolygon(source[0]) : undefined;
  if (source[0] === "CIRCLE") {
    const [x, y, r] = source.slice(1) as number[];
    if (source.length !== 4 || ![x, y, r].every(Number.isFinite)) return undefined;
    const sides = 48;
    const outer = r / Math.cos(Math.PI / sides);
    return Array.from({ length: sides }, (_, i): Point => {
      const a = (2 * Math.PI * i) / sides;
      return [x + outer * Math.cos(a), y + outer * Math.sin(a)];
    });
  }
  const numbers: number[] = [];
  for (const item of source) {
    if (typeof item === "number") numbers.push(item);
    else if (item !== "L") return undefined;
  }
  if (numbers.length < 4 || numbers.length % 2 !== 0) return undefined;
  const points: Point[] = [];
  for (let i = 0; i < numbers.length; i += 2) points.push([numbers[i], numbers[i + 1]]);
  return points;
}
