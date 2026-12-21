import { apiError, isRecord, optionalCall, toArray } from "../helpers.js";
import type { EasyEdaApi } from "../types.js";
import { parsePadsNetlist } from "./pinNets.js";
import { idOf, prop, readDrc, readPads, readPlanBoard, readRatlines, type ComponentItem } from "./planBoard.js";
import { checkPlan, clearanceFromRules } from "./planCheck.js";
import { ROUTING_GUIDE } from "../../../src/routingGuide.js";

/**
 * Local fork: whole-board reads and edits in one request, sent as easyeda_layout_json content.
 *
 *   {"boardRead": ["lines", "vias", "components", "pads", "pinNets", "netPorts", "ratlines", "drc"]}   read only, answered by prepare
 *   {"boardEdit": {"deleteLines": [], "deleteVias": [], "move": [], "tracks": [], "vias": []}}   prepare + CONFIRM
 *   {"boardUndo": true}   prepare + CONFIRM, takes back the last boardEdit while the board is unchanged since
 *   {"netPortEdit": [{"id": "...", "net": "NEW"}]}   prepare + CONFIRM, active schematic page
 *
 * boardEdit replaces the SES import, which skips nets with a pour, reports success while an earlier
 * import is still open, and leaves the connection graph stale. Its preview checks the plan (clearances, open
 * nets) without writing, and its answer carries the DRC result and the unrouted connections.
 */
type Point = [number, number];
export interface LineItem {
  id?: string;
  net: string;
  layer: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
  width: number;
}
export interface ViaItem {
  id?: string;
  net: string;
  x: number;
  y: number;
  hole: number;
  diameter: number;
}
export interface MoveItem {
  designator: string;
  x?: number;
  y?: number;
  rotation?: number;
}
export interface BoardEdit {
  deleteLines: string[];
  deleteVias: string[];
  move: MoveItem[];
  lines: LineItem[];
  vias: ViaItem[];
  rebuildPours: boolean;
}
export interface NetPortChange {
  id: string;
  net: string;
  direction: "IN" | "OUT" | "BI";
}
export type BoardRequest =
  | { kind: "read"; parts: string[] }
  | { kind: "edit"; edit: BoardEdit }
  | { kind: "undo" }
  | { kind: "netPorts"; changes: NetPortChange[] };

const READ_PARTS = ["lines", "vias", "components", "pads", "pinNets", "netPorts", "ratlines", "drc"];
/** Creating one primitive takes about 25 ms, and an execution has 45 s. */
const MAX_NEW_PRIMITIVES = 1000;

const bad = (message: string) => apiError("invalid_board_edit", message);

function list(value: unknown, name: string): unknown[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw bad(name + " must be an array.");
  return value;
}

function num(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) throw bad(name + " must be a finite number.");
  return value;
}

function text(value: unknown, name: string): string {
  if (typeof value !== "string" || !value.trim()) throw bad(name + " must be a non-empty string.");
  return value;
}

export function parseBoardRequest(content: string): BoardRequest | undefined {
  if (typeof content !== "string" || !/"(boardRead|boardEdit|boardUndo|netPortEdit)"/.test(content)) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(content);
  } catch {
    return undefined;
  }
  if (!isRecord(json)) return undefined;

  if (json.boardRead !== undefined) {
    const parts = list(json.boardRead, "boardRead").map(String);
    const unknown = parts.filter((part) => !READ_PARTS.includes(part));
    if (parts.length === 0 || unknown.length > 0) throw bad("boardRead takes any of: " + READ_PARTS.join(", ") + ".");
    return { kind: "read", parts };
  }

  if (json.boardUndo !== undefined) {
    if (json.boardUndo !== true) throw bad("boardUndo must be true.");
    return { kind: "undo" };
  }

  if (json.netPortEdit !== undefined) {
    const changes = list(json.netPortEdit, "netPortEdit").map((raw, i) => {
      const item = isRecord(raw) ? raw : {};
      const direction = item.direction ?? "BI";
      if (direction !== "IN" && direction !== "OUT" && direction !== "BI") {
        throw bad("netPortEdit[" + i + "].direction must be IN, OUT or BI.");
      }
      return {
        id: text(item.id, "netPortEdit[" + i + "].id"),
        net: text(item.net, "netPortEdit[" + i + "].net"),
        direction: direction as NetPortChange["direction"]
      };
    });
    if (changes.length === 0) throw bad("netPortEdit is empty.");
    if (new Set(changes.map((c) => c.id)).size !== changes.length) throw bad("netPortEdit names a port twice.");
    return { kind: "netPorts", changes };
  }

  if (!isRecord(json.boardEdit)) return undefined;
  const raw = json.boardEdit;
  const lines: LineItem[] = [];
  list(raw.tracks, "tracks").forEach((entry, i) => {
    const track = isRecord(entry) ? entry : {};
    const at = "tracks[" + i + "]";
    const points = list(track.points, at + ".points").map((p, k): Point => {
      if (!Array.isArray(p) || p.length !== 2) throw bad(at + ".points[" + k + "] must be [x, y].");
      return [num(p[0], at + ".points"), num(p[1], at + ".points")];
    });
    if (points.length < 2) throw bad(at + " needs at least two points.");
    const width = num(track.width, at + ".width");
    if (width <= 0) throw bad(at + ".width must be positive.");
    const layer = num(track.layer, at + ".layer");
    const net = text(track.net, at + ".net");
    for (let k = 1; k < points.length; k++) {
      const [x1, y1] = points[k - 1];
      const [x2, y2] = points[k];
      if (x1 === x2 && y1 === y2) continue;
      lines.push({ net, layer, x1, y1, x2, y2, width });
    }
  });
  const vias = list(raw.vias, "vias").map((entry, i): ViaItem => {
    const via = isRecord(entry) ? entry : {};
    const at = "vias[" + i + "]";
    const hole = num(via.hole, at + ".hole");
    const diameter = num(via.diameter, at + ".diameter");
    if (hole <= 0 || diameter <= hole) throw bad(at + " needs 0 < hole < diameter.");
    return { net: text(via.net, at + ".net"), x: num(via.x, at + ".x"), y: num(via.y, at + ".y"), hole, diameter };
  });
  const move = list(raw.move, "move").map((entry, i): MoveItem => {
    const item = isRecord(entry) ? entry : {};
    const at = "move[" + i + "]";
    const out: MoveItem = { designator: text(item.designator, at + ".designator") };
    for (const key of ["x", "y", "rotation"] as const)
      if (item[key] !== undefined) out[key] = num(item[key], at + "." + key);
    if (Object.keys(out).length === 1) throw bad(at + " changes nothing.");
    return out;
  });
  const edit: BoardEdit = {
    deleteLines: Array.from(new Set(list(raw.deleteLines, "deleteLines").map(String))),
    deleteVias: Array.from(new Set(list(raw.deleteVias, "deleteVias").map(String))),
    move,
    lines,
    vias,
    rebuildPours: raw.rebuildPours !== false
  };
  const created = lines.length + vias.length;
  if (created > MAX_NEW_PRIMITIVES) {
    throw bad(
      "boardEdit creates " + created + " primitives; the limit is " + MAX_NEW_PRIMITIVES + ". Split it by net."
    );
  }
  if (created + edit.deleteLines.length + edit.deleteVias.length + move.length === 0) throw bad("boardEdit is empty.");
  return { kind: "edit", edit };
}

async function readLines(eda: EasyEdaApi): Promise<LineItem[]> {
  return toArray(await eda.pcb_PrimitiveLine.getAll()).map((s) => ({
    id: idOf(s),
    net: String(prop(s, "getState_Net", "net") ?? ""),
    layer: Number(prop(s, "getState_Layer", "layer")),
    x1: Number(prop(s, "getState_StartX", "startX")),
    y1: Number(prop(s, "getState_StartY", "startY")),
    x2: Number(prop(s, "getState_EndX", "endX")),
    y2: Number(prop(s, "getState_EndY", "endY")),
    width: Number(prop(s, "getState_LineWidth", "lineWidth"))
  }));
}

async function readVias(eda: EasyEdaApi): Promise<ViaItem[]> {
  return toArray(await eda.pcb_PrimitiveVia.getAll()).map((v) => ({
    id: idOf(v),
    net: String(prop(v, "getState_Net", "net") ?? ""),
    x: Number(prop(v, "getState_X", "x")),
    y: Number(prop(v, "getState_Y", "y")),
    hole: Number(prop(v, "getState_HoleDiameter", "holeDiameter")),
    diameter: Number(prop(v, "getState_Diameter", "diameter"))
  }));
}

async function readComponents(eda: EasyEdaApi): Promise<ComponentItem[]> {
  return toArray(await eda.pcb_PrimitiveComponent.getAll()).map((c) => ({
    id: idOf(c),
    designator: String(prop(c, "getState_Designator", "designator") ?? ""),
    x: Number(prop(c, "getState_X", "x")),
    y: Number(prop(c, "getState_Y", "y")),
    rotation: Number(prop(c, "getState_Rotation", "rotation") ?? 0),
    layer: Number(prop(c, "getState_Layer", "layer"))
  }));
}

async function readNetPorts(eda: EasyEdaApi) {
  return toArray(await eda.sch_PrimitiveComponent.getAll())
    .filter((c) => /^net_?port$/i.test(String(prop(c, "getState_ComponentType", "componentType") ?? "")))
    .map((c) => ({
      id: idOf(c),
      net: String(prop(c, "getState_Net", "net") ?? prop(c, "getState_Name", "name") ?? ""),
      x: Number(prop(c, "getState_X", "x")),
      y: Number(prop(c, "getState_Y", "y")),
      rotation: Number(prop(c, "getState_Rotation", "rotation") ?? 0),
      mirror: Boolean(prop(c, "getState_Mirror", "mirror") ?? false)
    }));
}

/** Every line, via, component and pin of the board as compact rows; nothing is cut off. */
export async function readBoard(eda: EasyEdaApi, parts: string[]): Promise<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  if (parts.includes("lines")) {
    out.routingGuide = ROUTING_GUIDE;
    out.lineColumns = "id,net,layer,x1,y1,x2,y2,width";
    out.lines = (await readLines(eda)).map((s) => [s.id, s.net, s.layer, s.x1, s.y1, s.x2, s.y2, s.width]);
  }
  if (parts.includes("vias")) {
    out.viaColumns = "id,net,x,y,hole,diameter";
    out.vias = (await readVias(eda)).map((v) => [v.id, v.net, v.x, v.y, v.hole, v.diameter]);
  }
  if (parts.includes("components")) {
    out.componentColumns = "id,designator,x,y,rotation,layer";
    out.components = (await readComponents(eda)).map((c) => [c.id, c.designator, c.x, c.y, c.rotation, c.layer]);
  }
  if (parts.includes("pads")) {
    out.padColumns = "designator,number,net,layer (12 = all),x,y,rotation,shape";
    out.pads = (await readPads(eda, await readComponents(eda))).map((p) => [
      p.designator ?? "",
      p.number,
      p.net,
      p.layer,
      p.x,
      p.y,
      p.rotation,
      p.shape
    ]);
  }
  if (parts.includes("ratlines")) {
    const ratlines = await readRatlines(eda);
    out.ratlineColumns = "net,x1,y1,x2,y2,length";
    out.ratlines = ratlines ? ratlines.items : "not available in this EasyEDA version";
  }
  if (parts.includes("drc")) out.drc = (await readDrc(eda)) ?? "not available in this EasyEDA version";
  if (parts.includes("pinNets")) {
    const raw = await eda.pcb_Net.getNetlist("PADS");
    out.pinNets = Object.fromEntries(parsePadsNetlist(String(Array.isArray(raw) ? raw[0] : raw)));
  }
  if (parts.includes("netPorts")) {
    out.netPortColumns = "id,net,x,y,rotation,mirror";
    out.netPorts = (await readNetPorts(eda)).map((p) => [p.id, p.net, p.x, p.y, p.rotation, p.mirror]);
  }
  return out;
}

/** Checks the request against the live board and describes it, so that CONFIRM covers known objects only. */
export async function previewBoardEdit(eda: EasyEdaApi, edit: BoardEdit): Promise<Record<string, unknown>> {
  const lines = await readLines(eda);
  const vias = await readVias(eda);
  const components = await readComponents(eda);
  const lineIds = new Set(lines.map((s) => s.id));
  const viaIds = new Set(vias.map((v) => v.id));
  const missing = [
    ...edit.deleteLines.filter((id) => !lineIds.has(id)),
    ...edit.deleteVias.filter((id) => !viaIds.has(id))
  ];
  if (missing.length > 0)
    throw bad("Not on the board, so nothing was staged: " + missing.slice(0, 10).join(", ") + ".");
  if (edit.move.length > 0) {
    const known = new Set(components.map((c) => c.designator));
    const absent = edit.move.map((m) => m.designator).filter((d) => !known.has(d));
    if (absent.length > 0) throw bad("No such component on the board: " + absent.join(", ") + ".");
  }
  const netApi = eda.pcb_Net;
  const names = netApi?.getAllNetsName
    ? toArray(await optionalCall(() => netApi.getAllNetsName()))
    : netApi?.getAllNetName
      ? toArray(await optionalCall(() => netApi.getAllNetName()))
      : [];
  const nets = Array.from(new Set([...edit.lines, ...edit.vias].map((item) => item.net)));
  if (names.length > 0) {
    const known = new Set(names.map(String));
    const absent = nets.filter((net) => !known.has(net));
    if (absent.length > 0) throw bad("No such net on the board: " + absent.join(", ") + ".");
  }
  const offAngle = edit.lines.filter((s) => {
    const dx = Math.abs(s.x1 - s.x2);
    const dy = Math.abs(s.y1 - s.y2);
    return Math.min(dx, dy) > 0.25 && Math.abs(dx - dy) > 0.25;
  });
  const { board, unread } = await readPlanBoard(eda, { lines, vias, components });
  const rules = await optionalCall(() => eda.pcb_Drc?.getCurrentRuleConfiguration?.());
  const { clearance, source } = clearanceFromRules(rules);
  const report = checkPlan(board, edit, clearance);
  const { unchecked, ...found } = report;
  const planCheck = {
    ok: found.violationCount + found.openNets.length + found.looseCopper.length === 0,
    ...found,
    clearances: source,
    notChecked: [
      ...unchecked,
      ...unread,
      ...(board.pourNets.length > 0 ? ["connections of poured nets: " + board.pourNets.join(", ")] : [])
    ]
  };
  return {
    planCheck,
    deleteLines: edit.deleteLines.length,
    deleteVias: edit.deleteVias.length,
    moveComponents: edit.move.map((m) => m.designator),
    createSegments: edit.lines.length,
    createVias: edit.vias.length,
    nets,
    segmentsNot45: offAngle.length
  };
}

function onSegment(x: number, y: number, s: LineItem): boolean {
  const dx = s.x2 - s.x1;
  const dy = s.y2 - s.y1;
  const len = dx * dx + dy * dy;
  const t = len > 0 ? Math.max(0, Math.min(1, ((x - s.x1) * dx + (y - s.y1) * dy) / len)) : 0;
  return Math.hypot(x - s.x1 - t * dx, y - s.y1 - t * dy) < 1;
}

/** EasyEDA may join or split collinear tracks, so compare the copper and not the ids. */
function covered(s: LineItem, board: LineItem[]): boolean {
  const same = board.filter((b) => b.net === s.net && b.layer === s.layer);
  for (let i = 0; i <= 8; i++) {
    const x = s.x1 + ((s.x2 - s.x1) * i) / 8;
    const y = s.y1 + ((s.y2 - s.y1) * i) / 8;
    if (!same.some((b) => onSegment(x, y, b))) return false;
  }
  return true;
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The state of the copper and the parts, to tell whether anything changed since. */
const stamp = (lines: LineItem[], vias: ViaItem[], components: ComponentItem[]) =>
  JSON.stringify([lines, vias, components].map((items) => items.map((item) => JSON.stringify(item)).sort()));

const readStamp = async (eda: EasyEdaApi) =>
  stamp(await readLines(eda), await readVias(eda), await readComponents(eda));

/** The last committed edit; EasyEDA undoes "the last group", so nothing may have happened since. */
let lastEdit: { before: string; after: string } | undefined;

/** Waits until the unrouted connections stop changing; the graph is rebuilt in the background. */
async function settle(eda: EasyEdaApi, maxMs: number) {
  if (maxMs <= 0) return readRatlines(eda);
  if (typeof eda.pcb_Document?.getRatlines !== "function") {
    await pause(maxMs);
    return undefined;
  }
  const deadline = Date.now() + maxMs;
  let previous = "";
  let same = 0;
  let current = await readRatlines(eda);
  while (Date.now() < deadline && same < 3) {
    await pause(250);
    current = await readRatlines(eda);
    const text = JSON.stringify(current);
    same = text === previous ? same + 1 : 0;
    previous = text;
  }
  return current;
}

async function createLine(eda: EasyEdaApi, s: LineItem): Promise<string> {
  const made = await eda.pcb_PrimitiveLine.create(s.net, s.layer, s.x1, s.y1, s.x2, s.y2, s.width);
  if (!made) throw new Error("track " + s.net + " at " + s.x1 + "," + s.y1 + " was not created");
  return idOf(made);
}

async function createVia(eda: EasyEdaApi, v: ViaItem): Promise<string> {
  const made = await eda.pcb_PrimitiveVia.create(v.net, v.x, v.y, v.hole, v.diameter);
  if (!made) throw new Error("via " + v.net + " at " + v.x + "," + v.y + " was not created");
  return idOf(made);
}

export async function executeBoardEdit(
  eda: EasyEdaApi,
  edit: BoardEdit,
  settleMs = 3000
): Promise<Record<string, unknown>> {
  const linesBefore = await readLines(eda);
  const viasBefore = await readVias(eda);
  const dropLines = new Set(edit.deleteLines);
  const dropVias = new Set(edit.deleteVias);
  const deletedLines = linesBefore.filter((s) => dropLines.has(s.id as string));
  const deletedVias = viasBefore.filter((v) => dropVias.has(v.id as string));
  if (deletedLines.length !== dropLines.size || deletedVias.length !== dropVias.size) {
    throw apiError("stale_mutation", "The board changed since the preview; nothing was changed. Read it again.");
  }
  const components = await readComponents(eda);
  const newLines: string[] = [];
  const newVias: string[] = [];
  const moved: typeof components = [];
  let removed = false;
  let error: string | undefined;
  let rollback: string | undefined;
  let committed = false;

  // The connection graph is recalculated after every write while this is on, and it can go stale.
  const doc = eda.pcb_Document;
  const ratlines =
    typeof doc?.stopCalculatingRatline === "function" && typeof doc?.startCalculatingRatline === "function";
  if (ratlines) await optionalCall(() => doc.stopCalculatingRatline());
  // One undo step for the user, and EasyEDA's own rollback, which also brings the old ids back.
  const group: any =
    typeof doc?.beginCommandGroup === "function"
      ? await optionalCall(() => doc.beginCommandGroup("MCP board edit"))
      : undefined;
  const groupId = typeof group?.groupId === "string" ? group.groupId : undefined;
  lastEdit = undefined;
  try {
    try {
      removed = true;
      if (deletedLines.length > 0) await eda.pcb_PrimitiveLine.delete(edit.deleteLines);
      if (deletedVias.length > 0) await eda.pcb_PrimitiveVia.delete(edit.deleteVias);
      for (const m of edit.move) {
        const from = components.find((c) => c.designator === m.designator);
        if (!from) throw new Error("component " + m.designator + " is not on the board");
        moved.push(from);
        await eda.pcb_PrimitiveComponent.modify(from.id, {
          x: m.x ?? from.x,
          y: m.y ?? from.y,
          rotation: m.rotation ?? from.rotation
        });
      }
      for (const s of edit.lines) newLines.push(await createLine(eda, s));
      for (const v of edit.vias) newVias.push(await createVia(eda, v));
    } catch (cause) {
      error = cause instanceof Error ? cause.message : String(cause);
      const undone = groupId ? await optionalCall(() => doc.rollbackCommandGroup(groupId)) : false;
      try {
        if (undone === true) rollback = "done";
        else {
          if (newLines.length > 0) await eda.pcb_PrimitiveLine.delete(newLines);
          if (newVias.length > 0) await eda.pcb_PrimitiveVia.delete(newVias);
          for (const c of moved)
            await eda.pcb_PrimitiveComponent.modify(c.id, { x: c.x, y: c.y, rotation: c.rotation });
          if (removed) {
            const linesNow = await readLines(eda);
            const viasNow = new Set((await readVias(eda)).map((v) => v.id));
            for (const s of deletedLines) if (!covered(s, linesNow)) await createLine(eda, s);
            for (const v of deletedVias) if (!viasNow.has(v.id)) await createVia(eda, v);
          }
          rollback = "done";
        }
      } catch (undo) {
        rollback = "failed: " + (undo instanceof Error ? undo.message : String(undo));
      }
    }
    if (edit.rebuildPours && eda.pcb_PrimitivePour?.rebuildAllCopperRegions) {
      await optionalCall(() => eda.pcb_PrimitivePour.rebuildAllCopperRegions());
    }
    if (groupId && !error) committed = (await optionalCall(() => doc.commitCommandGroup(groupId))) === true;
  } finally {
    if (ratlines) await optionalCall(() => doc.startCalculatingRatline());
  }
  const unrouted = await settle(eda, settleMs);

  const linesAfter = await readLines(eda);
  const viasAfter = await readVias(eda);
  const expectedLines = error
    ? linesBefore
    : [...linesBefore.filter((s) => !dropLines.has(s.id as string)), ...edit.lines];
  const expectedVias = error ? viasBefore : [...viasBefore.filter((v) => !dropVias.has(v.id as string)), ...edit.vias];
  const missingLines = expectedLines.filter((s) => !covered(s, linesAfter));
  const missingVias = expectedVias.filter(
    (v) => !viasAfter.some((q) => q.net === v.net && Math.hypot(q.x - v.x, q.y - v.y) < 1)
  );
  const failedMoves: string[] = [];
  const now = await readComponents(eda);
  if (!error && edit.move.length > 0) {
    for (const m of edit.move) {
      const c = now.find((item) => item.designator === m.designator);
      const turned = c && m.rotation !== undefined ? (((c.rotation - m.rotation) % 360) + 360) % 360 : 0;
      if (
        !c ||
        Math.abs(c.x - (m.x ?? c.x)) > 0.5 ||
        Math.abs(c.y - (m.y ?? c.y)) > 0.5 ||
        Math.min(turned, 360 - turned) > 0.1
      ) {
        failedMoves.push(m.designator);
      }
    }
  }
  if (committed) {
    lastEdit = { before: stamp(linesBefore, viasBefore, components), after: stamp(linesAfter, viasAfter, now) };
  }
  const drc = await readDrc(eda);
  return {
    action: "board_edit",
    ok: !error && missingLines.length + missingVias.length + failedMoves.length === 0,
    ...(error ? { error, rollback } : {}),
    created: error ? { segments: 0, vias: 0 } : { segments: newLines.length, vias: newVias.length },
    totals: { lines: linesAfter.length, vias: viasAfter.length },
    missingLines,
    missingVias,
    failedMoves,
    undoable: committed,
    ...(drc ? { drc } : {}),
    ...(unrouted ? { unrouted: { total: unrouted.total, items: unrouted.items.slice(0, 50) } } : {}),
    // Kept in the answer so that a wrong deletion can be put back.
    deleted: { lines: deletedLines, vias: deletedVias }
  };
}

export async function previewBoardUndo(eda: EasyEdaApi): Promise<Record<string, unknown>> {
  if (typeof eda.pcb_Document?.undoLastCommandGroup !== "function") {
    throw apiError("capability_unavailable", "This EasyEDA version cannot undo a command group.");
  }
  if (!lastEdit) throw bad("There is no boardEdit to undo since the extension started.");
  if ((await readStamp(eda)) !== lastEdit.after) {
    throw bad("The board changed after the last boardEdit, so undoing it could take back someone else's work.");
  }
  return { undo: "last boardEdit" };
}

export async function executeBoardUndo(eda: EasyEdaApi, settleMs = 3000): Promise<Record<string, unknown>> {
  await previewBoardUndo(eda);
  const { before } = lastEdit as NonNullable<typeof lastEdit>;
  const undone = await eda.pcb_Document.undoLastCommandGroup();
  lastEdit = undefined;
  const unrouted = await settle(eda, settleMs);
  const restored = (await readStamp(eda)) === before;
  const drc = await readDrc(eda);
  return {
    action: "board_undo",
    ok: undone === true && restored,
    restored,
    ...(drc ? { drc } : {}),
    ...(unrouted ? { unrouted: { total: unrouted.total, items: unrouted.items.slice(0, 50) } } : {})
  };
}

export async function previewNetPorts(eda: EasyEdaApi, changes: NetPortChange[]): Promise<Record<string, unknown>> {
  const ports = await readNetPorts(eda);
  return {
    netPorts: changes.map((c) => {
      const port = ports.find((p) => p.id === c.id);
      if (!port) throw bad("No net port with id " + c.id + " on the active schematic page.");
      return { id: c.id, from: port.net, to: c.net };
    })
  };
}

/** EasyEDA refuses to modify a net port, so the port is replaced at the same place. */
export async function executeNetPorts(eda: EasyEdaApi, changes: NetPortChange[]): Promise<Record<string, unknown>> {
  const ports = await readNetPorts(eda);
  const work = changes.map((change) => ({ change, port: ports.find((p) => p.id === change.id) }));
  if (work.some((w) => !w.port))
    throw apiError("stale_mutation", "A net port is gone since the preview; nothing was changed.");
  const done: Array<{ id: string; from: string; to: string }> = [];
  let error: string | undefined;
  for (const { change, port } of work) {
    const p = port as NonNullable<typeof port>;
    const api = eda.sch_PrimitiveComponent;
    await api.delete([p.id]);
    const made = await optionalCall(() =>
      api.createNetPort(change.direction, change.net, p.x, p.y, p.rotation, p.mirror)
    );
    if (!made) {
      const back = await optionalCall(() => api.createNetPort(change.direction, p.net, p.x, p.y, p.rotation, p.mirror));
      error =
        "Port " +
        p.net +
        " could not become " +
        change.net +
        (back ? "; the old one was put back." : "; the old one is lost.");
      break;
    }
    done.push({ id: idOf(made), from: p.net, to: change.net });
  }
  const consistent: any =
    typeof eda.sch_Document?.waitForAllDocsConsistent === "function"
      ? await optionalCall(() => eda.sch_Document.waitForAllDocsConsistent({ timeoutMs: 10_000 }))
      : undefined;
  const after = await readNetPorts(eda);
  const missing = done.filter((d) => !after.some((p) => p.id === d.id && p.net === d.to));
  return {
    action: "net_port_edit",
    ok: !error && missing.length === 0,
    ...(error ? { error } : {}),
    changed: done,
    missing,
    ...(consistent ? { documentsSettled: consistent.ok === true } : {}),
    note: "Save the schematic before importing: its netlist is refreshed on save."
  };
}
