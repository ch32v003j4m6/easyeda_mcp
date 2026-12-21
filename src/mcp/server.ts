import { McpServer } from "@modelcontextprotocol/server";
import { registerEasyEdaTools } from "./registerTools.js";
import type { EditorClient } from "../editor/EditorClient.js";
import { PROTOCOL_VERSION } from "../protocol/messages.js";

import { MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../version.js";
import { ROUTING_GUIDE } from "../routingGuide.js";
export { MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../version.js";
export const MCP_BRIDGE_PROTOCOL_VERSION = PROTOCOL_VERSION;

export function createMcpServer(bridge: EditorClient): McpServer {
  const server = new McpServer(
    {
      name: MCP_SERVER_NAME,
      version: MCP_SERVER_VERSION
    },
    { instructions: ROUTING_GUIDE }
  );

  registerEasyEdaTools(server, bridge);

  return server;
}
