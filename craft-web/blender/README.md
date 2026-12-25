# Blender in the browser

This image serves Blender 5.3 as a web page. Blender runs in the visitor's own browser, so the
server only sends files and needs no GPU. The build is
[HeyPuter/blender-wasm](https://github.com/HeyPuter/blender-wasm), unchanged. This is an unofficial
image, and Blender is a trademark of the Blender Foundation.

```sh
docker run -d -p 8080:8080 hayone/blender:remote
```

Open `http://localhost:8080/`. Any other address needs https, because browsers only give threads and
the GPU to a secure page.

## What a visitor needs

- **Chrome or Edge 137 or later**, with a working GPU, for Blender inside an editor panel.
- **A browser with WebGPU** for Blender in its own tab.
- About 65 MB of download on the first visit, and about 30 seconds to start.

## Drive Blender from an agent

[craft-mcp](https://hub.docker.com/r/hayone/craft-mcp) is an MCP relay. Open Blender with the
relay's link, and an MCP client gets these tools: `scene_info`, `object_info`, `execute_python`,
`screenshot`, `render`, `render_animation`, `render_status`, `open_file`, `save`, `export` and `wait`.

The variable `EMBED_ORIGINS` (comma separated, for example `https://*.code.example.com`) lists the
editors that may show Blender in a panel and drive it, such as
[craft-vscode](https://github.com/hayone1/craft-vscode) in code-server. `EMBED_FILES=false` stops
those editors from sharing their workspace files with Blender.

## Limits of the browser build

- No video encoder: an animation renders to PNG frames.
- Cycles runs on the processor and is the default. EEVEE leaves out the lights in this build, so use
  it only for flat, light-emitting materials.
- On an older AMD graphics chip (Radeon Vega and earlier), the 3D view shows broken shapes. Cycles
  renders are right. A computer with two graphics chips usually gives Chrome the slower one: in
  Windows, set Chrome to **High performance** under **Settings** > **System** > **Display** >
  **Graphics**.
- A scene lives in the browser tab. Save it before you close the tab.

## Licence

Blender is free software under the GNU GPL, version 3 or later. `/SOURCE.txt` on the running site
says where the source code is.
