import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  executeBoardEdit,
  executeBoardUndo,
  executeNetPorts,
  parseBoardRequest,
  previewBoardEdit,
  readBoard
} from "./boardEdit.js";
import { comparePinNets, parsePadsNetlist } from "./pinNets.js";
import { executePcbExternalImportMutation, preparePcbExternalImportMutation } from "./pcbExternalImportMutations.js";
import { extensionMutations } from "./mutationManager.js";

function board(options: { failLineAt?: number; documentType?: string } = {}) {
  let next = 100;
  let made = 0;
  let lines: any[] = [
    { primitiveId: "l1", net: "A", layer: 1, startX: 0, startY: 0, endX: 100, endY: 0, lineWidth: 10 },
    { primitiveId: "l2", net: "GND", layer: 1, startX: 0, startY: 50, endX: 100, endY: 50, lineWidth: 10 }
  ];
  let vias: any[] = [{ primitiveId: "v1", net: "A", x: 100, y: 0, holeDiameter: 12, diameter: 24 }];
  const comps: any[] = [{ primitiveId: "c1", designator: "U1", x: 0, y: 0, rotation: 0, layer: 1 }];
  const order: string[] = [];
  const eda: any = {
    dmt_SelectControl: {
      getCurrentDocumentInfo: vi.fn(async () => ({ documentType: options.documentType ?? "pcb", uuid: "doc-1" }))
    },
    pcb_Document: {
      stopCalculatingRatline: vi.fn(async () => order.push("stop")),
      startCalculatingRatline: vi.fn(async () => order.push("start"))
    },
    pcb_Net: {
      getAllNetsName: async () => ["A", "GND"],
      getNetlist: async () => ["*PART*\nU1 X\n*NET*\n*SIGNAL* A\nU1.1 R1.2\n*SIGNAL* GND\nU1.2\n*END*"]
    },
    pcb_PrimitiveLine: {
      getAll: async () => lines,
      restore: async (old: any[]) => {
        lines = old;
      },
      delete: vi.fn(async (ids: string[]) => {
        lines = lines.filter((s) => !ids.includes(s.primitiveId));
      }),
      create: vi.fn(
        async (
          net: string,
          layer: number,
          startX: number,
          startY: number,
          endX: number,
          endY: number,
          lineWidth: number
        ) => {
          if (++made === options.failLineAt) throw new Error("nope");
          order.push("line");
          const line = { primitiveId: "n" + next++, net, layer, startX, startY, endX, endY, lineWidth };
          lines = [...lines, line];
          return line;
        }
      )
    },
    pcb_PrimitiveVia: {
      getAll: async () => vias,
      restore: async (old: any[]) => {
        vias = old;
      },
      delete: vi.fn(async (ids: string[]) => {
        vias = vias.filter((v) => !ids.includes(v.primitiveId));
      }),
      create: vi.fn(async (net: string, x: number, y: number, holeDiameter: number, diameter: number) => {
        const via = { primitiveId: "n" + next++, net, x, y, holeDiameter, diameter };
        vias = [...vias, via];
        return via;
      })
    },
    pcb_PrimitiveComponent: {
      getAll: async () => comps,
      modify: vi.fn(async (id: string, p: any) =>
        Object.assign(
          comps.find((c) => c.primitiveId === id),
          p
        )
      )
    },
    pcb_PrimitivePour: { rebuildAllCopperRegions: vi.fn(async () => order.push("pour")) }
  };
  return { eda, order, lines: () => lines, vias: () => vias, comps };
}

const EDIT = {
  boardEdit: {
    deleteLines: ["l1"],
    deleteVias: ["v1"],
    move: [{ designator: "U1", x: 10, rotation: 90 }],
    tracks: [
      {
        net: "A",
        layer: 1,
        width: 10,
        points: [
          [0, 0],
          [20, 20],
          [80, 20]
        ]
      },
      {
        net: "GND",
        layer: 2,
        width: 15,
        points: [
          [0, 90],
          [50, 90]
        ]
      }
    ],
    vias: [{ net: "GND", x: 50, y: 90, hole: 12, diameter: 24 }]
  }
};
const parsed = (json: unknown) => parseBoardRequest(JSON.stringify(json)) as any;

describe("boardEdit", () => {
  beforeEach(() => extensionMutations.invalidateAll());

  it("ignores other layout JSON and rejects malformed requests", () => {
    expect(parseBoardRequest('{"placements":[]}')).toBeUndefined();
    expect(() => parsed({ boardEdit: {} })).toThrow(/empty/);
    expect(() => parsed({ boardRead: ["everything"] })).toThrow(/boardRead takes/);
    expect(() => parsed({ boardEdit: { tracks: [{ net: "A", layer: 1, width: 10, points: [[0, 0]] }] } })).toThrow(
      /two points/
    );
    expect(() => parsed({ boardEdit: { vias: [{ net: "A", x: 0, y: 0, hole: 24, diameter: 12 }] } })).toThrow(/hole/);
  });

  it("replaces routing including the pour net and verifies the copper", async () => {
    const b = board();
    const res: any = await executeBoardEdit(b.eda, parsed(EDIT).edit, 0);
    expect(res).toMatchObject({
      ok: true,
      created: { segments: 3, vias: 1 },
      missingLines: [],
      missingVias: [],
      failedMoves: []
    });
    expect(res.deleted.lines.map((s: any) => s.id)).toEqual(["l1"]);
    expect(b.lines().some((s) => s.primitiveId === "l2")).toBe(true);
    expect(b.comps[0]).toMatchObject({ x: 10, y: 0, rotation: 90 });
    expect(b.order[0]).toBe("stop");
    expect(b.order.slice(-2)).toEqual(["pour", "start"]);
  });

  it("puts the board back when a primitive cannot be created", async () => {
    const b = board({ failLineAt: 2 });
    const res: any = await executeBoardEdit(b.eda, parsed(EDIT).edit, 0);
    expect(res).toMatchObject({ ok: false, error: "nope", rollback: "done", missingLines: [], missingVias: [] });
    expect(b.lines()).toHaveLength(2);
    expect(b.vias()).toHaveLength(1);
    expect(b.comps[0]).toMatchObject({ x: 0, rotation: 0 });
    expect(b.order.at(-1)).toBe("start");
  });

  it("uses one EasyEDA command group, which can be undone while the board is unchanged", async () => {
    const b = board();
    const doc = b.eda.pcb_Document;
    const before = { lines: b.lines(), vias: b.vias(), comp: { ...b.comps[0] } };
    const restore = async () => {
      await b.eda.pcb_PrimitiveLine.restore(before.lines);
      await b.eda.pcb_PrimitiveVia.restore(before.vias);
      Object.assign(b.comps[0], before.comp);
      return true;
    };
    doc.beginCommandGroup = vi.fn(async () => ({ groupId: "g1" }));
    doc.commitCommandGroup = vi.fn(async () => true);
    doc.rollbackCommandGroup = vi.fn(restore);
    doc.undoLastCommandGroup = vi.fn(restore);
    doc.getRatlines = async () => ({ items: [], hasMore: false });
    b.eda.pcb_Drc = { checkDetailed: async () => ({ state: "passed", totalCount: 0, failedItems: 0, violations: [] }) };

    const res: any = await executeBoardEdit(b.eda, parsed(EDIT).edit, 0);
    expect(res).toMatchObject({ ok: true, undoable: true, drc: { state: "passed" }, unrouted: { total: 0 } });
    expect(doc.commitCommandGroup).toHaveBeenCalledWith("g1");
    expect(await executeBoardUndo(b.eda, 0)).toMatchObject({ ok: true, restored: true });
    await expect(executeBoardUndo(b.eda, 0)).rejects.toThrow(/no boardEdit to undo/);

    await executeBoardEdit(b.eda, parsed(EDIT).edit, 0);
    await b.eda.pcb_PrimitiveVia.create("GND", 7, 7, 12, 24);
    await expect(executeBoardUndo(b.eda, 0)).rejects.toThrow(/changed after the last boardEdit/);
    expect(doc.undoLastCommandGroup).toHaveBeenCalledTimes(1);
  });

  it("lets EasyEDA roll a failed edit back", async () => {
    const b = board({ failLineAt: 1 });
    const before = b.lines();
    b.eda.pcb_Document.beginCommandGroup = async () => ({ groupId: "g1" });
    b.eda.pcb_Document.rollbackCommandGroup = vi.fn(async () => {
      await b.eda.pcb_PrimitiveLine.restore(before);
      await b.eda.pcb_PrimitiveVia.restore([
        { primitiveId: "v1", net: "A", x: 100, y: 0, holeDiameter: 12, diameter: 24 }
      ]);
      Object.assign(b.comps[0], { x: 0, y: 0, rotation: 0 });
      return true;
    });
    const res: any = await executeBoardEdit(b.eda, parsed(EDIT).edit, 0);
    expect(res).toMatchObject({ ok: false, rollback: "done", undoable: false, missingLines: [], missingVias: [] });
    expect(b.eda.pcb_Document.rollbackCommandGroup).toHaveBeenCalledWith("g1");
    expect(b.lines().map((s) => s.primitiveId)).toEqual(["l1", "l2"]);
    expect(b.eda.pcb_PrimitiveLine.create).toHaveBeenCalledTimes(1);
  });

  it("checks the plan in the preview without writing", async () => {
    const b = board();
    b.eda.pcb_PrimitiveComponent.getAllPinsByPrimitiveId = async () => [
      { primitiveId: "c1e1", padNumber: "1", net: "GND", layer: 1, x: 0, y: 200, rotation: 0, pad: ["RECT", 20, 20, 0] }
    ];
    const tracks = [
      {
        net: "A",
        layer: 1,
        width: 10,
        points: [
          [-50, 200],
          [50, 200]
        ]
      }
    ];
    const preview: any = await previewBoardEdit(b.eda, parsed({ boardEdit: { tracks } }).edit);
    expect(preview.planCheck.ok).toBe(false);
    expect(preview.planCheck.violations[0].between).toContain("U1.1");
    expect(b.eda.pcb_PrimitiveLine.create).not.toHaveBeenCalled();
  });

  it("changes nothing when an object to delete is already gone", async () => {
    const b = board();
    await b.eda.pcb_PrimitiveLine.delete(["l1"]);
    await expect(executeBoardEdit(b.eda, parsed(EDIT).edit, 0)).rejects.toThrow(/nothing was changed/);
    expect(b.eda.pcb_PrimitiveLine.create).not.toHaveBeenCalled();
  });

  it("reads the whole board without a cap and without a mutation", async () => {
    const b = board();
    b.eda.pcb_PrimitiveVia.getAll = async () =>
      Array.from({ length: 450 }, (_, i) => ({
        primitiveId: "v" + i,
        net: "GND",
        x: i,
        y: 0,
        holeDiameter: 12,
        diameter: 24
      }));
    const out: any = await readBoard(b.eda, ["vias", "pinNets"]);
    expect(out.vias).toHaveLength(450);
    expect(out.pinNets).toEqual({ "U1.1": "A", "R1.2": "A", "U1.2": "GND" });
    const res: any = await preparePcbExternalImportMutation(() => b.eda, {
      format: "easyeda_layout_json",
      content: JSON.stringify({ boardRead: ["lines"] })
    } as any);
    expect(res.lines).toHaveLength(2);
    expect(res.confirmation).toBeUndefined();
    expect(res.routingGuide).toMatch(/Do not use the native autorouter/);
  });

  it("still needs CONFIRM for an edit, and stages nothing for unknown ids or nets", async () => {
    const b = board();
    const prepare = (json: unknown) =>
      preparePcbExternalImportMutation(() => b.eda, {
        format: "easyeda_layout_json",
        content: JSON.stringify(json)
      } as any);
    const res: any = await prepare(EDIT);
    expect(res.confirmation).toMatch(/^CONFIRM pcb:import_external /);
    expect(res.preview).toMatchObject({ deleteLines: 1, createSegments: 3, createVias: 1, segmentsNot45: 0 });
    expect(b.eda.pcb_PrimitiveLine.create).not.toHaveBeenCalled();
    await expect(prepare({ boardEdit: { deleteLines: ["zz"] } })).rejects.toThrow(/Not on the board/);
    await expect(prepare({ boardEdit: { vias: [{ net: "B", x: 0, y: 0, hole: 12, diameter: 24 }] } })).rejects.toThrow(
      /No such net/
    );
    await expect(prepare({ netPortEdit: [{ id: "p1", net: "B" }] })).rejects.toThrow(/active schematic/);
  });

  it("replaces net ports in place", async () => {
    let ports: any[] = [
      { primitiveId: "p1", componentType: "netport", net: "PWM1", x: 5, y: 6, rotation: 180, mirror: false },
      { primitiveId: "u1", componentType: "part", net: "", x: 0, y: 0 }
    ];
    const eda: any = {
      sch_PrimitiveComponent: {
        getAll: async () => ports,
        delete: async (ids: string[]) => {
          ports = ports.filter((p) => !ids.includes(p.primitiveId));
        },
        createNetPort: vi.fn(
          async (_dir: string, net: string, x: number, y: number, rotation: number, mirror: boolean) => {
            const port = { primitiveId: "p2", componentType: "netport", net, x, y, rotation, mirror };
            ports = [...ports, port];
            return port;
          }
        )
      }
    };
    const res: any = await executeNetPorts(eda, parsed({ netPortEdit: [{ id: "p1", net: "PWM8" }] }).changes);
    expect(eda.sch_PrimitiveComponent.createNetPort).toHaveBeenCalledWith("BI", "PWM8", 5, 6, 180, false);
    expect(res).toMatchObject({ ok: true, changed: [{ id: "p2", from: "PWM1", to: "PWM8" }], missing: [] });
  });

  it("runs a prepared edit through the import executor", async () => {
    vi.useFakeTimers();
    const b = board();
    const run = executePcbExternalImportMutation(() => b.eda, { boardRequest: parsed(EDIT) });
    await vi.runAllTimersAsync();
    expect((await run).readback).toMatchObject({ action: "board_edit", ok: true });
    vi.useRealTimers();
  });

  it("compares nets pin by pin", () => {
    const pcb = parsePadsNetlist("*NET*\r\n*SIGNAL* A\r\nU1.1\r\n*SIGNAL* B\r\nU1.2\r\n*END*");
    const res = comparePinNets(
      new Map([
        ["U1.1", "A"],
        ["U1.2", "C"]
      ]),
      pcb
    );
    expect(res).toEqual({
      comparedPins: 2,
      differenceCount: 1,
      differences: [{ pin: "U1.2", schematic: "C", pcb: "B" }]
    });
  });
});
