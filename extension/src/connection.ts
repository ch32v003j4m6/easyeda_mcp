import {
  PROTOCOL_VERSION,
  evaluateProtocolCompatibility,
  type ProtocolCompatibility,
  type BridgeErrorMessage
} from "../../src/protocol/messages.js";
import { EXTENSION_VERSION } from "../../src/version.js";
import { getBridgeUri, type ExtensionBridgeConfig } from "./bridgeConfig.js";
import {
  collectDiagnostics as collectDiagnosticsHelper,
  diagnosticHints,
  isPermissionLikeError
} from "./diagnostics.js";
import { apiError, ensureApi, log, normalizeError, optionalCall, sanitize, showMessage } from "./helpers.js";
import { extractDocumentIdentity } from "./identity.js";
import type { EasyEdaApi } from "./types.js";

export const WS_ID = "easyeda-mcp-bridge";

/** Unanswered pings after which the connection counts as lost. */
const MAX_MISSED_PINGS = 3;
const DEFAULT_PING_INTERVAL_MS = 5_000;
/** Lower bound for the delay that repeats without end. */
const MIN_REPEAT_DELAY_MS = 1_000;
const INSTANCE_KEY = "mcpBridgeActiveInstance";

export type ConnectionPhase = "idle" | "connecting" | "connected" | "blocked";

export type ConnectionState = {
  phase: ConnectionPhase;
  attemptIndex: number;
  lastError?: BridgeErrorMessage["error"];
  lastOpenAt?: string;
  lastStatusAt?: string;
  lastHandshakeAt?: string;
  lastAttemptAt?: string;
  connectedOnce: boolean;
  compatibility: ProtocolCompatibility;
  reconnectTimer?: ReturnType<typeof setTimeout>;
  openTimeoutTimer?: ReturnType<typeof setTimeout>;
  heartbeatTimer?: ReturnType<typeof setInterval>;
  pingTimer?: ReturnType<typeof setInterval>;
};

export interface BridgeConnectionOptions {
  api: () => EasyEdaApi;
  bridgeConfig: ExtensionBridgeConfig;
  onMessage: (raw: string) => Promise<void>;
  getCapabilities: () => Record<string, unknown>;
  onConnectionChanged?: () => void;
}

export interface BridgeConnection {
  ensureConnected(options: { reason: string; manual: boolean; resetAttempts?: boolean }): Promise<void>;
  connect(): void;
  reconnect(): void;
  send(message: Record<string, unknown>): void;
  getStatus(): Promise<Record<string, unknown>>;
  emitStatusUpdate(): Promise<void>;
  collectDiagnostics(): Promise<Record<string, unknown>>;
  getState(): Readonly<ConnectionState>;
}

export function createBridgeConnection(options: BridgeConnectionOptions): BridgeConnection {
  const { api, bridgeConfig, onMessage, getCapabilities, onConnectionChanged } = options;

  const connectionState: ConnectionState = {
    phase: "idle",
    attemptIndex: 0,
    connectedOnce: false,
    compatibility: evaluateProtocolCompatibility(PROTOCOL_VERSION)
  };

  const instanceId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  let instanceClaimed = false;
  let blockedMessageShown = false;
  let serverAnswersPings = false;
  let missedPings = 0;

  /**
   * After an update the old copy of the extension keeps running next to the new one. Both would reconnect
   * forever and take the connection from each other, so the copy started (or connected by hand) last is noted
   * in the extension's settings and the others stop retrying.
   */
  async function claimInstance(): Promise<void> {
    instanceClaimed = false;
    try {
      instanceClaimed = Boolean(await api().sys_Storage?.setExtensionUserConfig?.(INSTANCE_KEY, instanceId));
    } catch {
      // Without the settings every copy keeps retrying.
    }
  }

  function isSuperseded(): boolean {
    if (!instanceClaimed) {
      return false;
    }
    try {
      const active = api().sys_Storage?.getExtensionUserConfig?.(INSTANCE_KEY);
      return typeof active === "string" && active !== instanceId;
    } catch {
      return false;
    }
  }

  function stopTraffic(): void {
    if (connectionState.heartbeatTimer) {
      clearInterval(connectionState.heartbeatTimer);
      connectionState.heartbeatTimer = undefined;
    }
    if (connectionState.pingTimer) {
      clearInterval(connectionState.pingTimer);
      connectionState.pingTimer = undefined;
    }
  }

  function clearOpenTimeout(): void {
    if (connectionState.openTimeoutTimer) {
      clearTimeout(connectionState.openTimeoutTimer);
      connectionState.openTimeoutTimer = undefined;
    }
  }

  function resetConnectionTimers(): void {
    clearOpenTimeout();
    if (connectionState.reconnectTimer) {
      clearTimeout(connectionState.reconnectTimer);
      connectionState.reconnectTimer = undefined;
    }
    stopTraffic();
  }

  function send(message: Record<string, unknown>): void {
    ensureApi("sys_WebSocket", "send", api());
    try {
      api().sys_WebSocket.send(WS_ID, JSON.stringify(message));
    } catch (error) {
      handleConnectionFailure(normalizeError(error), {
        manual: false,
        shouldRetry: true
      });
      throw error;
    }
  }

  async function getStatus(): Promise<Record<string, unknown>> {
    const documentInfo = await optionalCall(() => api().dmt_SelectControl?.getCurrentDocumentInfo?.());
    const documentIdentity = extractDocumentIdentity(documentInfo);
    return {
      connected: connectionState.phase === "connected",
      connectionState: connectionState.phase,
      extensionVersion: EXTENSION_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      compatibility: connectionState.compatibility,
      capabilities: getCapabilities(),
      documentIdentity,
      activeDocumentType: documentIdentity.documentType,
      projectName: documentIdentity.projectName,
      documentName: documentIdentity.documentName,
      message: connectionState.lastError?.message,
      documentInfo: sanitize(documentInfo),
      updatedAt: new Date().toISOString()
    };
  }

  async function emitStatusUpdate(): Promise<void> {
    send({
      kind: "status",
      compatibility: connectionState.compatibility,
      status: await getStatus()
    });
    connectionState.lastStatusAt = new Date().toISOString();
  }

  function startHeartbeat(): void {
    if (connectionState.heartbeatTimer) {
      clearInterval(connectionState.heartbeatTimer);
    }
    connectionState.heartbeatTimer = setInterval(() => {
      void emitStatusUpdate().catch((error) => {
        handleConnectionFailure(normalizeError(error), {
          manual: false,
          shouldRetry: true
        });
      });
    }, bridgeConfig.heartbeatIntervalMs);
  }

  /**
   * EasyEDA has no close event and send() on a closed connection does not fail, so a stopped server is noticed
   * only by its silence. Servers that never answer a ping are older ones and are left alone.
   */
  function startPings(): void {
    if (connectionState.pingTimer) {
      clearInterval(connectionState.pingTimer);
    }
    serverAnswersPings = false;
    missedPings = 0;
    connectionState.pingTimer = setInterval(() => {
      if (serverAnswersPings && missedPings >= MAX_MISSED_PINGS) {
        handleConnectionFailure(
          normalizeError(apiError("bridge_connection_lost", "The EasyEDA MCP server stopped answering.")),
          { manual: false, shouldRetry: true }
        );
        return;
      }
      missedPings += 1;
      try {
        send({ kind: "event", event: "ping" });
      } catch {
        // send() has already scheduled the reconnection.
      }
    }, bridgeConfig.pingIntervalMs ?? DEFAULT_PING_INTERVAL_MS);
  }

  function isPong(raw: unknown): boolean {
    if (typeof raw !== "string" || raw.length > 100) {
      return false;
    }
    try {
      return (JSON.parse(raw) as { kind?: unknown }).kind === "pong";
    } catch {
      return false;
    }
  }

  function handleConnectionFailure(
    error: BridgeErrorMessage["error"],
    failureOptions: { manual: boolean; shouldRetry: boolean }
  ): void {
    onConnectionChanged?.();
    resetConnectionTimers();

    connectionState.lastError = error;
    connectionState.compatibility = evaluateProtocolCompatibility(PROTOCOL_VERSION);
    connectionState.phase = isPermissionLikeError(error) ? "blocked" : "idle";

    if (failureOptions.shouldRetry && !isSuperseded()) {
      const delays = bridgeConfig.reconnectDelayMs;
      const nextAttempt = connectionState.attemptIndex + 1;
      const delayMs =
        nextAttempt < delays.length ? delays[nextAttempt] : Math.max(delays.at(-1) ?? 0, MIN_REPEAT_DELAY_MS);
      connectionState.attemptIndex = nextAttempt;
      connectionState.reconnectTimer = setTimeout(() => {
        connectionState.reconnectTimer = undefined;
        if (isSuperseded()) {
          return;
        }
        void ensureConnected({
          reason: "retry",
          manual: false
        });
      }, delayMs);
    }

    // The retries go on in the background, so only a manual attempt or a missing permission needs the user.
    const newlyBlocked = connectionState.phase === "blocked" && !blockedMessageShown;
    if (failureOptions.manual || newlyBlocked) {
      blockedMessageShown = connectionState.phase === "blocked";
      showMessage("EasyEDA MCP Bridge", [error.message, "", ...diagnosticHints(error, bridgeConfig)].join("\n"));
    }
  }

  async function startBridge(startOptions: { reason: string; manual: boolean }): Promise<void> {
    ensureApi("sys_WebSocket", "register", api());
    resetConnectionTimers();
    connectionState.phase = "connecting";
    connectionState.lastAttemptAt = new Date().toISOString();

    const wsUri = getBridgeUri(bridgeConfig);
    const attemptIndex = connectionState.attemptIndex;
    const openTimeoutMs = bridgeConfig.openTimeoutMs;

    connectionState.openTimeoutTimer = setTimeout(() => {
      const error = apiError("bridge_open_timeout", `Timed out waiting for EasyEDA MCP Bridge to open ${wsUri}.`);
      handleConnectionFailure(normalizeError(error), {
        manual: startOptions.manual,
        shouldRetry: true
      });
    }, openTimeoutMs);

    // EasyEDA ignores a second register() while a connection with this id is open. After an update the old
    // copy of the extension still holds it and would go on answering the calls with its old code.
    if (typeof api().sys_WebSocket.close === "function") {
      try {
        api().sys_WebSocket.close(WS_ID, 1000, "Replaced by a newer EasyEDA MCP Bridge instance.");
      } catch {
        // Nothing was open.
      }
    }

    try {
      api().sys_WebSocket.register(
        WS_ID,
        wsUri,
        async (event: MessageEvent<string>) => {
          missedPings = 0;
          if (isPong(event.data)) {
            serverAnswersPings = true;
            return;
          }
          await onMessage(event.data);
        },
        async () => {
          onConnectionChanged?.();
          connectionState.phase = "connected";
          connectionState.lastOpenAt = new Date().toISOString();
          connectionState.lastHandshakeAt = connectionState.lastOpenAt;
          connectionState.lastError = undefined;
          connectionState.compatibility = evaluateProtocolCompatibility(PROTOCOL_VERSION);
          connectionState.attemptIndex = 0;
          blockedMessageShown = false;
          clearOpenTimeout();
          send({
            kind: "hello",
            client: "easyeda-pro-extension",
            version: EXTENSION_VERSION,
            protocolVersion: PROTOCOL_VERSION,
            compatibility: connectionState.compatibility,
            capabilities: getCapabilities(),
            status: await getStatus()
          });
          startHeartbeat();
          startPings();
          if (!connectionState.connectedOnce || startOptions.manual) {
            connectionState.connectedOnce = true;
            showMessage("EasyEDA MCP Bridge", `Connected to ${wsUri}.`);
          }
        }
      );
    } catch (error) {
      handleConnectionFailure(normalizeError(error), {
        manual: startOptions.manual,
        shouldRetry: true
      });
      return;
    }

    if (startOptions.manual || attemptIndex < bridgeConfig.reconnectDelayMs.length) {
      log("warn", `Bridge connection attempt ${attemptIndex + 1} started for ${startOptions.reason} -> ${wsUri}`);
    }
  }

  async function ensureConnected(connectOptions: {
    reason: string;
    manual: boolean;
    resetAttempts?: boolean;
  }): Promise<void> {
    if (connectOptions.resetAttempts) {
      connectionState.attemptIndex = 0;
    }
    if (connectOptions.reason !== "retry") {
      void claimInstance();
    }

    if (connectionState.phase === "connecting") {
      return;
    }

    if (connectionState.phase === "connected" && !connectOptions.manual) {
      return;
    }

    await startBridge(connectOptions);
  }

  return {
    ensureConnected,
    connect(): void {
      void ensureConnected({ reason: "manual-connect", manual: true, resetAttempts: true });
    },
    reconnect(): void {
      onConnectionChanged?.();
      resetConnectionTimers();
      connectionState.phase = "idle";
      connectionState.attemptIndex = 0;
      void ensureConnected({ reason: "manual-reconnect", manual: true, resetAttempts: true });
    },
    send,
    getStatus,
    emitStatusUpdate,
    collectDiagnostics: () => collectDiagnosticsHelper(api, bridgeConfig, connectionState),
    getState: () => connectionState
  };
}
