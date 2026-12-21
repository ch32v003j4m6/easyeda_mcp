import { describe, expect, it, vi } from "vitest";
import { createExportHandlers, pickManufactureApi } from "./exportHandlers.js";

describe("exportHandlers", () => {
  describe("pickManufactureApi", () => {
    it("selects sch_ManufactureData automatically when active document is a schematic", async () => {
      const schMfg = { getBomFile: vi.fn() };
      const pcbMfg = { getBomFile: vi.fn() };
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({ documentType: 1, title: "Main.esch" }))
        },
        sch_ManufactureData: schMfg,
        pcb_ManufactureData: pcbMfg
      });

      const picked = await pickManufactureApi(api as any, undefined, "getBomFile");
      expect(picked).toBe(schMfg);
    });

    it("selects pcb_ManufactureData automatically when active document is a PCB", async () => {
      const schMfg = { getBomFile: vi.fn() };
      const pcbMfg = { getBomFile: vi.fn() };
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({ documentType: 3, title: "Main.epcb" }))
        },
        sch_ManufactureData: schMfg,
        pcb_ManufactureData: pcbMfg
      });

      const picked = await pickManufactureApi(api as any, undefined, "getBomFile");
      expect(picked).toBe(pcbMfg);
    });

    it("respects explicit scope override regardless of active document", async () => {
      const schMfg = { getBomFile: vi.fn() };
      const pcbMfg = { getBomFile: vi.fn() };
      const api = () => ({
        dmt_SelectControl: {
          getCurrentDocumentInfo: vi.fn(async () => ({ documentType: 1, title: "Main.esch" }))
        },
        sch_ManufactureData: schMfg,
        pcb_ManufactureData: pcbMfg
      });

      const picked = await pickManufactureApi(api as any, "pcb", "getBomFile");
      expect(picked).toBe(pcbMfg);
    });
  });

  describe("exportPdf", () => {
    it("prefers sch_ManufactureData.getPdfFile before getExportDocumentFile on schematics", async () => {
      const pdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x34]);
      const getPdfFile = vi.fn(async () => pdfBytes);
      const getExportDocumentFile = vi.fn(async () => pdfBytes);
      const saveFile = vi.fn(async () => ({ ok: true }));

      const handlers = createExportHandlers(
        () =>
          ({
            dmt_SelectControl: {
              getCurrentDocumentInfo: vi.fn(async () => ({ documentType: 1, title: "Main.esch" }))
            },
            sch_ManufactureData: { getPdfFile, getExportDocumentFile },
            pcb_ManufactureData: { getPdfFile: vi.fn() },
            sys_FileSystem: { saveFile }
          }) as any
      );

      const res = (await handlers.exportPdf({ fileName: "sheet-out" })) as Record<string, unknown>;
      expect(res.saved).toBe(true);
      expect(res.fileName).toBe("sheet-out.pdf");
      expect(getPdfFile).toHaveBeenCalledWith("sheet-out");
      expect(getExportDocumentFile).not.toHaveBeenCalled();
    });

    it("throws capability_unavailable when schematic PDF APIs are absent", async () => {
      const handlers = createExportHandlers(
        () =>
          ({
            dmt_SelectControl: {
              getCurrentDocumentInfo: vi.fn(async () => ({ documentType: 1, title: "Main.esch" }))
            },
            sch_ManufactureData: {},
            pcb_ManufactureData: { getPdfFile: vi.fn() },
            sys_FileSystem: { saveFile: vi.fn() }
          }) as any
      );

      await expect(handlers.exportPdf({ scope: "schematic", fileName: "sheet-out" })).rejects.toThrow(
        /Schematic PDF export/i
      );
    });
  });

  describe("saving without a dialog", () => {
    const setup = (fsOverrides: Record<string, unknown> = {}, existing: string[] = []) => {
      const files = new Set(existing);
      const saveFile = vi.fn(async () => undefined);
      const saveFileToFileSystem = vi.fn(async (path: string) => {
        files.add(path);
        return true;
      });
      const createDirectoryInFileSystem = vi.fn(async (path: string) => {
        files.add(path);
        return true;
      });
      const handlers = createExportHandlers(
        () =>
          ({
            pcb_ManufactureData: { getGerberFile: vi.fn(async () => new Uint8Array([0x50, 0x4b, 3, 4])) },
            sys_FileSystem: {
              saveFile,
              saveFileToFileSystem,
              createDirectoryInFileSystem,
              existsPathInFileSystem: vi.fn(async (path: string) => files.has(path)),
              getEdaPath: vi.fn(async () => "/docs/EasyEDA-Pro"),
              ...fsOverrides
            }
          }) as any
      );
      return { handlers, saveFile, saveFileToFileSystem, createDirectoryInFileSystem };
    };

    it("writes to destinationPath and never opens the dialog", async () => {
      const { handlers, saveFile, createDirectoryInFileSystem } = setup();
      const res = (await handlers.exportGerber({ fileName: "g", destinationPath: "/out/" })) as any;
      expect(res).toMatchObject({ saved: true, savedVia: "direct", path: "/out/g.zip" });
      expect(createDirectoryInFileSystem).toHaveBeenCalled();
      expect(saveFile).not.toHaveBeenCalled();
    });

    it("defaults to the exports folder and keeps an existing file", async () => {
      const { handlers } = setup({}, ["/docs/EasyEDA-Pro/exports", "/docs/EasyEDA-Pro/exports/g.zip"]);
      const res = (await handlers.exportGerber({ fileName: "g" })) as any;
      expect(res.path).toBe("/docs/EasyEDA-Pro/exports/g-2.zip");
    });

    it("uses the exports folder when destinationPath is refused, and says why", async () => {
      const { handlers, saveFile } = setup({
        createDirectoryInFileSystem: vi.fn(async (path: string) => {
          if (path.startsWith("/out")) throw new Error("not allowed");
          return true;
        })
      });
      const res = (await handlers.exportGerber({ fileName: "g", destinationPath: "/out" })) as any;
      expect(res).toMatchObject({ savedVia: "direct", path: "/docs/EasyEDA-Pro/exports/g.zip" });
      expect(res.warnings.join(" ")).toContain("not allowed");
      expect(saveFile).not.toHaveBeenCalled();
    });

    it("opens the dialog only when no folder can be written", async () => {
      const { handlers, saveFile } = setup({ saveFileToFileSystem: vi.fn(async () => false) });
      const res = (await handlers.exportGerber({ fileName: "g" })) as any;
      expect(res.savedVia).toBe("dialog");
      expect(saveFile).toHaveBeenCalledTimes(1);
    });

    it("rejects a relative destination", async () => {
      const { handlers } = setup();
      await expect(handlers.exportGerber({ fileName: "g", destinationPath: "out" })).rejects.toThrow(/absolute/);
    });
  });

  describe("searchLibrary", () => {
    it("unwraps footprint/package object metadata to a clean string name", async () => {
      const handlers = createExportHandlers(
        () =>
          ({
            lib_Device: {
              search: vi.fn(async () => [
                {
                  uuid: "dev-1",
                  name: "R_10k",
                  footprint: { libraryUuid: "lib-1", uuid: "fp-1", name: "R0402" }
                }
              ])
            }
          }) as any
      );

      const res = (await handlers.searchLibrary({ query: "10k" })) as any;
      expect(res.count).toBe(1);
      expect(res.results[0].package).toBe("R0402");
    });
  });
});
