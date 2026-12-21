import { isRecord, optionalCall, toArray } from "../helpers.js";
import type { EasyEdaApi } from "../types.js";
import type { LineItem, ViaItem } from "./boardEdit.js";
import { readPadShape } from "./padShape.js";
import { parsePolygon, type AreaItem, type PadItem, type PlanBoard, type Point } from "./planCheck.js";

/** Local fork: reads the parts of a live board that a plan is checked against. */
const NO_WIRES = 5;
const OUTLINE_LAYER = 11;

export function prop(obj: unknown, getter: string, field: string): unknown {
  if (!isRecord(obj)) return undefined;
  const fn = obj[getter];
  if (typeof fn === "function") {
    const value = fn.call(obj);
    if (value !== undefined && value !== null) return value;
  }
  return obj[field];
}

export const idOf = (obj: unknown) => String(prop(obj, "getState_PrimitiveId", "primitiveId") ?? "");

export interface ComponentItem {
  id: string;
  designator: string;
  x: number;
  y: number;
  rotation: number;
  layer: number;
}

async function all(api: any): Promise<unknown[]> {
  return typeof api?.getAll === "function" ? toArray(await optionalCall(() => api.getAll())) : [];
}

export async function readPads(eda: EasyEdaApi, components: ComponentItem[]): Promise<PadItem[]> {
  const pads = new Map<string, PadItem>();
  const add = (raw: unknown, part?: ComponentItem) => {
    const { shape } = readPadShape(raw);
    const id = idOf(raw);
    if (pads.has(id)) return;
    pads.set(id, {
      ...(part ? { owner: part.id, designator: part.designator } : {}),
      number: String(prop(raw, "getState_PadNumber", "padNumber") ?? ""),
      net: String(prop(raw, "getState_Net", "net") ?? ""),
      layer: Number(prop(raw, "getState_Layer", "layer")),
      x: Number(prop(raw, "getState_X", "x")),
      y: Number(prop(raw, "getState_Y", "y")),
      rotation: Number(prop(raw, "getState_Rotation", "rotation") ?? 0),
      shape: shape ?? []
    });
  };
  const api = eda.pcb_PrimitiveComponent;
  if (typeof api?.getAllPinsByPrimitiveId === "function") {
    const groups = await Promise.all(components.map((c) => optionalCall(() => api.getAllPinsByPrimitiveId(c.id))));
    groups.forEach((pins, i) => toArray(pins).forEach((pin) => add(pin, components[i])));
  }
  for (const raw of await all(eda.pcb_PrimitivePad)) {
    const parent = prop(raw, "getState_ParentComponentPrimitiveId", "parentComponentPrimitiveId");
    const id = idOf(raw);
    add(
      raw,
      components.find((c) => c.id === parent || (c.id !== "" && id.startsWith(c.id)))
    );
  }
  return Array.from(pads.values());
}

function contour(raw: unknown, getter: string, field: string): Point[] | undefined {
  const value = prop(raw, getter, field);
  if (Array.isArray(value)) return parsePolygon(value);
  if (!isRecord(value)) return undefined;
  return parsePolygon(typeof value.getSource === "function" ? value.getSource() : value.polygon);
}

export async function readPlanBoard(
  eda: EasyEdaApi,
  known: { lines: LineItem[]; vias: ViaItem[]; components: ComponentItem[] }
): Promise<{ board: PlanBoard; unread: string[] }> {
  const unread: string[] = [];
  const areas = async (api: unknown, name: string, keep: (raw: unknown) => boolean) => {
    const out: AreaItem[] = [];
    let skipped = 0;
    for (const raw of (await all(api)).filter(keep)) {
      const polygon = contour(raw, "getState_ComplexPolygon", "complexPolygon");
      if (!polygon) skipped++;
      else {
        out.push({
          net: String(prop(raw, "getState_Net", "net") ?? ""),
          layer: Number(prop(raw, "getState_Layer", "layer")),
          polygon
        });
      }
    }
    if (skipped > 0) unread.push(skipped + " " + name + "(s) with curves or holes");
    return out;
  };
  const pads = await readPads(eda, known.components);
  const fills = await areas(eda.pcb_PrimitiveFill, "fill", () => true);
  const keepouts = await areas(eda.pcb_PrimitiveRegion, "keepout", (raw) =>
    toArray(prop(raw, "getState_RuleType", "ruleType"))
      .map(Number)
      .includes(NO_WIRES)
  );
  const onOutline = (raw: unknown) => Number(prop(raw, "getState_Layer", "layer")) === OUTLINE_LAYER;
  const outline: Point[][] = [];
  for (const raw of (await all(eda.pcb_PrimitivePolyline)).filter(onOutline)) {
    const points = contour(raw, "getState_Polygon", "polygon");
    if (points) outline.push(points);
    else unread.push("a board outline with curves");
  }
  for (const s of known.lines.filter((line) => line.layer === OUTLINE_LAYER)) {
    outline.push([
      [s.x1, s.y1],
      [s.x2, s.y2]
    ]);
  }
  if ((await all(eda.pcb_PrimitiveArc)).some(onOutline)) unread.push("arcs in the board outline");
  if (outline.length === 0) unread.push("the board outline");
  const pourNets = (await all(eda.pcb_PrimitivePour)).map((raw) => String(prop(raw, "getState_Net", "net") ?? ""));
  return {
    board: {
      lines: known.lines,
      vias: known.vias,
      components: known.components,
      pads,
      fills,
      keepouts,
      outline,
      pourNets: Array.from(new Set(pourNets.filter(Boolean)))
    },
    unread
  };
}

/** Runs the DRC and returns flat results. An incomplete run is reported as such, never as a pass. */
export async function readDrc(eda: EasyEdaApi): Promise<Record<string, unknown> | undefined> {
  if (typeof eda.pcb_Drc?.checkDetailed !== "function") return undefined;
  try {
    const result = await eda.pcb_Drc.checkDetailed();
    const violations = toArray(result?.violations);
    return {
      state: result?.state,
      totalCount: result?.totalCount,
      failedItems: result?.failedItems,
      violations: violations.slice(0, 50)
    };
  } catch (error) {
    return { state: "incomplete", error: error instanceof Error ? error.message : String(error) };
  }
}

/** The connections that are still not routed. */
export async function readRatlines(eda: EasyEdaApi): Promise<{ total: number; items: unknown[] } | undefined> {
  if (typeof eda.pcb_Document?.getRatlines !== "function") return undefined;
  const rows: unknown[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 50; page++) {
    const result: any = await optionalCall(() => eda.pcb_Document.getRatlines(cursor ? { cursor } : {}));
    if (!result) return undefined;
    for (const r of toArray(result.items) as any[]) {
      rows.push([r.net, r.start?.x, r.start?.y, r.end?.x, r.end?.y, Math.round(Number(r.length))]);
    }
    if (!result.hasMore || !result.nextCursor) break;
    cursor = result.nextCursor;
  }
  return { total: rows.length, items: rows };
}
