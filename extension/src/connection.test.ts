import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import WebSocket from "ws";
import { EasyEdaBridge } from "../../src/bridge/EasyEdaBridge.js";
import { createBridgeConnection, WS_ID } from "./connection.js";

describe("Extension BridgeConnection", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("registers websocket and transitions through connection lifecycle", async () => {
    let _registeredOnMessage: ((event: MessageEvent<string>) => Promise<void>) | undefined;
    let registeredOnOpen: (() => Promise<void>) | undefined;
    const sentMessages: string[] = [];

    const mockApi = {
      sys_WebSocket: {
        register: vi.fn((_id: string, _uri: string, onMsg: any, onOpen: any) => {
          _registeredOnMessage = onMsg;
          registeredOnOpen = onOpen;
        }),
        send: vi.fn((_id: string, data: string) => {
          sentMessages.push(data);
        })
      },
      sys_Dialog: {
        showInformationMessage: vi.fn()
      },
      dmt_SelectControl: {
        getCurrentDocumentInfo: vi.fn(async () => ({ uuid: "doc-1", name: "Board.pcb", documentType: 3 }))
      }
    };

    let connectionChangedCalled = false;
    const conn = createBridgeConnection({
      api: () => mockApi,
      bridgeConfig: {
        host: "127.0.0.1",
        port: 8765,
        openTimeoutMs: 2000,
        heartbeatIntervalMs: 10000,
        reconnectDelayMs: [0, 1000, 2000]
      },
      onMessage: async () => {},
      getCapabilities: () => ({ drcCheck: true }),
      onConnectionChanged: () => {
        connectionChangedCalled = true;
      }
    });

    expect(conn.getState().phase).toBe("idle");

    await conn.ensureConnected({ reason: "test", manual: false });
    expect(conn.getState().phase).toBe("connecting");
    expect(mockApi.sys_WebSocket.register).toHaveBeenCalledWith(
      WS_ID,
      "ws://127.0.0.1:8765",
      expect.any(Function),
      expect.any(Function)
    );

    // Trigger onOpen
    await registeredOnOpen?.();
    expect(conn.getState().phase).toBe("connected");
    expect(connectionChangedCalled).toBe(true);
    expect(sentMessages.length).toBeGreaterThan(0);

    const hello = JSON.parse(sentMessages[0]);
    expect(hello.kind).toBe("hello");
    expect(hello.capabilities).toEqual({ drcCheck: true });
    expect(hello.status.connected).toBe(true);
  });

  it("closes a connection left by an older copy of the extension before registering", async () => {
    const order: string[] = [];
    const conn = createBridgeConnection({
      api: () => ({
        sys_WebSocket: {
          register: () => order.push("register"),
          send: vi.fn(),
          close: (id: string) => {
            order.push("close " + id);
            throw new Error("no such connection");
          }
        }
      }),
      bridgeConfig: {
        host: "127.0.0.1",
        port: 8765,
        openTimeoutMs: 2000,
        heartbeatIntervalMs: 10000,
        reconnectDelayMs: [0]
      },
      onMessage: async () => {},
      getCapabilities: () => ({})
    });
    await conn.ensureConnected({ reason: "test", manual: false });
    expect(order).toEqual(["close " + WS_ID, "register"]);
  });

  it("handles open timeout and schedules reconnection", async () => {
    const mockApi = {
      sys_WebSocket: {
        register: vi.fn(),
        send: vi.fn()
      },
      sys_Dialog: {
        showInformationMessage: vi.fn()
      }
    };

    const conn = createBridgeConnection({
      api: () => mockApi,
      bridgeConfig: {
        host: "127.0.0.1",
        port: 8765,
        openTimeoutMs: 1500,
        heartbeatIntervalMs: 10000,
        reconnectDelayMs: [0, 1000]
      },
      onMessage: async () => {},
      getCapabilities: () => ({})
    });

    await conn.ensureConnected({ reason: "timeout-test", manual: false });
    expect(conn.getState().phase).toBe("connecting");

    // Advance past timeout
    vi.advanceTimersByTime(1600);

    // After failure with retry left:
    expect(conn.getState().phase).toBe("idle");
    expect(conn.getState().lastError?.code).toBe("bridge_open_timeout");
  });

  describe("automatic reconnection", () => {
    const config = {
      host: "127.0.0.1",
      port: 8765,
      openTimeoutMs: 1000,
      heartbeatIntervalMs: 15000,
      pingIntervalMs: 5000,
      reconnectDelayMs: [0, 1000]
    };

    const setup = (storage: Map<string, unknown> = new Map()) => {
      const sockets: Array<{ message: (data: string) => void; open: () => Promise<void> }> = [];
      const pings: string[] = [];
      const dialog = vi.fn();
      const conn = createBridgeConnection({
        api: () => ({
          sys_WebSocket: {
            register: (_id: string, _uri: string, onMessage: any, onOpen: any) =>
              sockets.push({ message: (data) => void onMessage({ data }), open: () => onOpen() }),
            send: (_id: string, data: string) => {
              if (data.includes('"ping"')) pings.push(data);
            },
            close: vi.fn()
          },
          sys_Storage: {
            getExtensionUserConfig: (key: string) => storage.get(key),
            setExtensionUserConfig: async (key: string, value: unknown) => {
              storage.set(key, value);
              return true;
            }
          },
          sys_Dialog: { showInformationMessage: dialog }
        }),
        bridgeConfig: config,
        onMessage: async () => {},
        getCapabilities: () => ({})
      });
      return { conn, sockets, pings, dialog };
    };

    it("keeps trying without a dialog while no server is running", async () => {
      const { conn, sockets, dialog } = setup();
      await conn.ensureConnected({ reason: "activation", manual: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(sockets.length).toBeGreaterThan(20);
      expect(dialog).not.toHaveBeenCalled();
    });

    it("stays connected while pings are answered and reconnects when the answers stop", async () => {
      const { conn, sockets, pings } = setup();
      await conn.ensureConnected({ reason: "activation", manual: false });
      await sockets[0].open();
      for (let index = 0; index < 10; index += 1) {
        await vi.advanceTimersByTimeAsync(5000);
        sockets[0].message('{"kind":"pong"}');
      }
      expect(pings.length).toBe(10);
      expect(sockets.length).toBe(1);

      await vi.advanceTimersByTimeAsync(22_000);
      expect(sockets.length).toBeGreaterThan(1);
      await sockets.at(-1)?.open();
      expect(conn.getState().phase).toBe("connected");
    });

    it("leaves a server alone that never answers pings", async () => {
      const { conn, sockets } = setup();
      await conn.ensureConnected({ reason: "activation", manual: false });
      await sockets[0].open();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(sockets.length).toBe(1);
      expect(conn.getState().phase).toBe("connected");
    });

    it("stops the old copy of the extension once a newer one has started", async () => {
      const storage = new Map<string, unknown>();
      const older = setup(storage);
      const newer = setup(storage);
      await older.conn.ensureConnected({ reason: "activation", manual: false });
      await vi.advanceTimersByTimeAsync(100);
      await newer.conn.ensureConnected({ reason: "activation", manual: false });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(older.sockets.length).toBe(1);
      expect(newer.sockets.length).toBeGreaterThan(20);
    });

    it("comes back by itself after the real server restarts, although EasyEDA reports no close", async () => {
      vi.useRealTimers();
      const logger = { error: () => {}, warn: () => {} } as any;
      const start = async (port: number) => {
        const bridge = new EasyEdaBridge({ host: "127.0.0.1", port, logger } as any);
        await bridge.start();
        return bridge;
      };
      let bridge = await start(0);
      const port = Number(new URL(bridge.endpoint).port);
      let socket: WebSocket | undefined;
      const conn = createBridgeConnection({
        api: () => ({
          sys_WebSocket: {
            register: (_id: string, uri: string, onMessage: any, onOpen: any) => {
              const opened = new WebSocket(uri);
              socket = opened;
              opened.on("error", () => undefined);
              opened.on("open", () => void onOpen());
              opened.on("message", (data) => void onMessage({ data: data.toString() }));
            },
            // Like EasyEDA: sending on a closed connection is silently dropped.
            send: (_id: string, data: string) => {
              if (socket?.readyState === WebSocket.OPEN) socket.send(data);
            },
            close: () => socket?.terminate()
          },
          sys_Dialog: { showInformationMessage: vi.fn() }
        }),
        bridgeConfig: { ...config, port, openTimeoutMs: 200, pingIntervalMs: 40, reconnectDelayMs: [0, 50] },
        onMessage: async () => {},
        getCapabilities: () => ({})
      });
      try {
        await conn.ensureConnected({ reason: "activation", manual: false });
        await vi.waitFor(() => expect(bridge.getStatus().connectionState).toBe("connected"), 5000);
        await new Promise((resolve) => setTimeout(resolve, 150));
        await bridge.stop();
        await new Promise((resolve) => setTimeout(resolve, 600));
        bridge = await start(port);
        await vi.waitFor(() => expect(bridge.getStatus().connectionState).toBe("connected"), 8000);
        expect(bridge.getStatus().extensionVersion).toBeTruthy();
      } finally {
        await bridge.stop();
        clearTimeout(conn.getState().reconnectTimer);
        clearTimeout(conn.getState().openTimeoutTimer);
        clearInterval(conn.getState().pingTimer);
        clearInterval(conn.getState().heartbeatTimer);
        socket?.terminate();
      }
    }, 20_000);
  });
});
