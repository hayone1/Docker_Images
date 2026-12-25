#!/usr/bin/env node
// blender-cli mcp --connect <host:port>: the MCP server for Blender in a browser tab. Like the craft
// apps' CLIs in bridge mode, it speaks MCP on stdio and sends each request over the control
// connection that relay.mjs carries to the tab (JSON lines; BLENDER_CONTROL_TOKEN signs in).
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const at = process.argv.indexOf("--connect");
const [host, port] = String(process.argv[at + 1] ?? "").split(":");
if (process.argv[2] !== "mcp" || at < 0 || !Number(port)) {
  console.error("usage: blender-cli mcp --connect <host:port>");
  process.exit(2);
}

const socket = connect(Number(port), host);
const waiting = new Map();
let nextId = 1;
const send = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  socket.write(`${JSON.stringify({ id, method, params })}\n`);
});
createInterface({ input: socket }).on("line", (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const w = waiting.get(msg.id);
  waiting.delete(msg.id);
  if (msg.ok) w?.resolve(msg.result);
  else w?.reject(new Error(msg.error ?? "Blender refused the request"));
});
socket.on("error", (e) => { console.error(`blender-cli: ${e.message}`); process.exit(1); });
socket.on("close", () => process.exit(0));
await send("auth", { token: process.env.BLENDER_CONTROL_TOKEN ?? "" });

const str = (description) => ({ type: "string", description });
const int = (description) => ({ type: "integer", description });
const bool = (description) => ({ type: "boolean", description });
const image = {
  engine: { type: "string", enum: ["eevee", "cycles"], description: "Default: the scene's engine, which is cycles in a new scene. cycles runs on the person's CPU and is right. eevee leaves out all lights in this build: only use it for emission materials (its first render takes about 30 s)." },
  width: int("Pixels. Default: the scene's."),
  height: int("Pixels. Default: the scene's."),
  samples: int("Render samples. Start low (cycles 32, eevee 16)."),
  transparent: bool("Render with an alpha background."),
};
const TOOLS = [
  ["scene_info", "The open scene: objects, camera, engine, resolution, frames, materials, and the files in Blender's /work folder. Call it first.", {}],
  ["object_info", "One object: transform, size, modifiers, materials, and a mesh's face, triangle and n-gon counts.", { name: str("The object's name") }, ["name"]],
  ["execute_python", "Run Python in the open Blender (5.3, bpy and numpy). Set `result` to what you want back; prints come back too. This is Blender in the person's browser tab: it has no network, no subprocess, no FFmpeg, and only the bundled add-ons. Files it reads and writes live in /work.", { code: str("Python source") }, ["code"], "python"],
  ["screenshot", "A quick picture of the 3D viewport, or of the camera's view, without a full render (under a second).", { view: { type: "string", enum: ["viewport", "camera"], description: "Default: viewport" }, width: int("Default 960"), height: int("Default 540") }],
  ["render", "Render one frame to a PNG and see it. The file is kept for craft_get_file.", { ...image, frame: int("Default: the current frame"), name: str("File name, default render.png") }],
  ["render_animation", "Render a frame range to PNGs in one zip (frames <name>/00001.png and on). It returns at once; follow it with render_status. Copy the zip with craft_get_file and encode it with ffmpeg in the workspace.", { ...image, start: int("First frame"), end: int("Last frame"), step: int("Every nth frame, for a fast preview"), name: str("Zip name, default frames.zip") }],
  ["render_status", "How far render_animation is, and its zip's name once it is done.", { stop: bool("Stop the render") }],
  ["open_file", "Open a .blend, or import .glb, .gltf, .fbx, .obj, .stl, .ply or .svg, from Blender's /work folder. craft_send_file puts a workspace file there and opens it already.", { path: str("The file's name or path in /work") }, ["path"]],
  ["save", "Save the scene as a .blend with its textures packed. The file is kept for craft_get_file; the scene lives only in the browser tab until you copy it.", { name: str("File name, default the open file's") }],
  ["export", "Export the scene or the selection as a model file, kept for craft_get_file.", { name: str("File name; the ending picks the format"), format: { type: "string", enum: ["glb", "fbx", "obj", "stl", "ply"] }, selected: bool("Only the selected objects") }],
  ["wait", "Get the answer of a request that came back as pending.", { id: str("The pending id") }, ["id"]],
].map(([name, description, properties, required = [], method = name]) => ({
  method, tool: { name, description, inputSchema: { type: "object", properties, ...(required.length ? { required } : {}) } },
}));

const server = new Server({ name: "blender", version: "1.0.0" }, { capabilities: { tools: {} } });
server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: TOOLS.map((t) => t.tool) }));
server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
  const t = TOOLS.find((x) => x.tool.name === params.name);
  try {
    if (!t) throw new Error(`unknown tool: ${params.name}`);
    const { image: picture, ...rest } = await send(t.method, params.arguments ?? {});
    return { content: [
      ...(picture?.data ? [{ type: "image", data: picture.data, mimeType: picture.mimeType }] : []),
      { type: "text", text: JSON.stringify(rest) },
    ] };
  } catch (e) {
    return { isError: true, content: [{ type: "text", text: e.message }] };
  }
});
await server.connect(new StdioServerTransport());
