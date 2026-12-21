/**
 * Local fork: how the assistant is expected to route a PCB. The extension returns it with board reads and
 * autorouter previews, and the server sends it as MCP instructions.
 */
export const ROUTING_GUIDE = [
  "Route PCBs yourself: plan the tracks and write them with boardEdit. Do not use the native autorouter (autoroute, startAutoRouting) unless the user asks for it in this conversation.",
  '1. Read the board with easyeda_prepare_pcb_external_import, format easyeda_layout_json, content {"boardRead":["lines","vias","components","pads","pinNets"]}. If the project has a board the user routed, study its style first.',
  "2. Untangle before routing: move or rotate parts, and look for crossings that a swap of equivalent MCU, driver or resistor-array pins would remove. Propose or make such schematic swaps as the user has allowed, and list every changed firmware pin.",
  "3. Style: only horizontal, vertical and 45 degree segments; long diagonals instead of small chamfers; signals of one bus run parallel at an even pitch and turn together; tracks enter pads straight, at 90 degrees to the pad edge; few vias; wide power tracks; no loops or detours.",
  "4. Send the plan as one boardEdit request and read planCheck in the answer before confirming: it lists clearance violations with coordinates, nets left open and loose copper. Fix the plan and send it again until planCheck.ok is true. Connections of poured nets such as GND are not checked there, so check GND stubs and vias yourself.",
  '5. Write it in one {"boardEdit":{"deleteLines":[],"deleteVias":[],"move":[],"tracks":[],"vias":[]}} request and confirm it. The answer carries the DRC result and the unrouted connections. {"boardUndo":true} takes the last edit back. Look at a render, fix what is wrong and save only at 0 errors.'
].join("\n");
