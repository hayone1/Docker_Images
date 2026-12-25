// Blender (HeyPuter/blender-wasm) in the browser: window.blender for craft-remote.js (the agent's
// requests) and craft-files.js (files in and out). bridge.py answers the requests inside Blender;
// the two sides swap JSON files in the page's in-memory file system. BRIDGE_PY is bridge.py's text,
// put in by inject.py.
(() => {
  const WORK = "/work";
  const REQ = "/tmp/craft/req";
  const RES = "/tmp/craft/res";
  const WAIT_MS = 100_000; // below the relay's 120 s; a longer request is picked up with `wait`
  const framed = window.parent !== window;
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  const $ = (id) => document.getElementById(id);
  const fs = () => window.Module.FS;

  let ready = false;
  let problem = "";
  // main.js of blender-wasm adds these to Blender's command line.
  window.__BARGS = ["--python-expr", BRIDGE_PY];

  if (!window.crossOriginIsolated) {
    problem = framed
      ? "Blender can't run inside this editor panel in this browser (it needs Chrome or Edge 137 or later). Open Blender in its own browser tab instead."
      : "Blender needs a cross-origin isolated page. Open it over https in a current browser.";
  }

  // A panel can't show the browser's folder picker, so Blender takes its download route there.
  if (framed) window.showDirectoryPicker = undefined;

  // ---- start ------------------------------------------------------------------------------------
  // This build draws broken shapes in the viewport on AMD chips of the GCN family (Radeon Vega in
  // many laptops). Cycles renders are right there. Say so, to the person and to the agent.
  let limits = "";
  async function checkChip() {
    const info = (await navigator.gpu?.requestAdapter().catch(() => null))?.info;
    if (info?.vendor !== "amd" || !/^gcn/.test(info.architecture ?? "")) return;
    limits = "On this computer's graphics chip (older AMD), the 3D viewport and blender_screenshot show broken shapes. Cycles renders are right: check the scene with small renders.";
    const note = document.createElement("div");
    note.style.cssText = "position:fixed;z-index:9999;left:50%;bottom:40px;transform:translateX(-50%);max-width:560px;padding:12px 44px 12px 16px;background:#1d2430;color:#fff;font:14px/1.45 system-ui,sans-serif;border:1px solid #4a5568";
    note.textContent = "The 3D view shows broken shapes on this computer's graphics chip (an older AMD chip). Renders with Cycles are right. If the computer has a second graphics chip, open Windows Settings > System > Display > Graphics, set your browser to High performance, and restart the browser.";
    const close = document.createElement("button");
    close.textContent = "\u00d7";
    close.ariaLabel = "Close";
    close.style.cssText = "position:absolute;top:6px;right:8px;background:none;border:0;color:inherit;font-size:20px;cursor:pointer";
    close.onclick = () => note.remove();
    note.append(close);
    document.body.append(note);
  }

  async function boot() {
    // The button is in the page from the start, enabled; upstream's script sets onclick and disables
    // it until the downloads are in.
    while (!$("start-btn")?.onclick) await wait(50);
    if (problem) {
      const box = $("gpu-warning");
      if (box) { box.hidden = false; $("gpu-warning-text").textContent = problem; }
      return;
    }
    // Enabled once the downloads are in and a GPU is there. A software renderer waits for the
    // person's tick, as upstream does.
    while ($("start-btn").disabled) {
      if ($("gpu-warning") && !$("gpu-warning").hidden) problem = $("gpu-warning-text").textContent.trim();
      await wait(200);
    }
    problem = "";
    hooks();
    if (!window.Module) $("start-btn").click();
    // Touching the file system before the wasm runtime is up aborts it, so wait for the window first.
    while (!window.__BGUI__?.window) await wait(200);
    for (;;) {
      try { fs().readdir(REQ); break; } catch { await wait(200); }
    }
    ready = true;
    void checkChip();
  }

  // File > Open and Save in a panel: the device's file picker, and the editor's save dialog.
  function hooks() {
    if (!framed) return;
    window.__blenderFileOpenHook = () => {
      const pick = document.createElement("input");
      pick.type = "file";
      pick.multiple = true;
      pick.accept = ".blend,.glb,.gltf,.fbx,.obj,.stl,.ply,.svg,.png,.jpg,.jpeg,.webp,.exr,.hdr,.ttf,.otf";
      pick.onchange = async () => { for (const f of pick.files) await addFile(f, f.name).catch((e) => console.warn(`blender: ${e.message}`)); };
      pick.click();
    };
    const download = window.__blenderSaveDownload;
    window.__blenderSaveDownload = (path) => {
      if (!window.craftHostSave) return download(path);
      const bytes = fs().readFile(path);
      window.craftHostSave({ name: path.split("/").pop() || "untitled.blend", saveAs: false, bytes });
    };
  }

  // ---- requests ---------------------------------------------------------------------------------
  let next = 1;
  const read = (path) => { try { return fs().readFile(path); } catch { return null; } };
  const base64 = (bytes) => {
    let s = "";
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
  };

  async function settle(id) {
    const path = `${RES}/${id}.json`;
    const until = performance.now() + WAIT_MS;
    let bytes;
    while (!(bytes = read(path))) {
      if (performance.now() > until) return { pending: id, note: "Blender is still working on this. Call wait with this id." };
      await wait(30);
    }
    fs().unlink(path);
    const reply = JSON.parse(new TextDecoder().decode(bytes));
    if (limits && reply.result?.blender) reply.result = { limits, ...reply.result };
    if (!reply.ok) throw new Error(reply.error);
    const result = reply.result;
    if (result?.files) {
      result.files = result.files.map((file) => {
        const data = read(file);
        const name = file.split("/").pop();
        if (data) window.craftFiles?.keep(name, new Blob([data]));
        return name;
      });
    }
    if (result?.image) result.image = { mimeType: "image/png", data: base64(read(result.image) ?? new Uint8Array()) };
    return result;
  }

  async function request(method, params = {}) {
    if (!ready) {
      for (let i = 0; i < 180 && !ready && !problem; i++) await wait(500);
      if (!ready) throw new Error(problem || "Blender is still starting; try again in a moment.");
    }
    if (method === "wait") return settle(String(params.id));
    const id = `${Date.now()}-${String(next++).padStart(6, "0")}`;
    fs().writeFile(`${REQ}/${id}.part`, JSON.stringify({ method, params }));
    fs().rename(`${REQ}/${id}.part`, `${REQ}/${id}.json`);
    return settle(id);
  }

  // ---- files ------------------------------------------------------------------------------------
  async function addFile(file, name) {
    const path = `${WORK}/${String(name || file.name).split(/[\\/]/).pop().replace(/[^\w.() -]/g, "_")}`;
    const bytes = new Uint8Array(await file.arrayBuffer());
    // This build's writeFile adds to a file that is already there, so remove the old one first.
    if (read(path)) fs().unlink(path);
    fs().writeFile(path, bytes);
    return { path, ...(await request("open_file", { path })) };
  }

  window.blender = { request, addFile, get ready() { return ready; }, get problem() { return problem; } };

  // Files dropped on Blender from the desktop.
  addEventListener("dragover", (e) => { if ([...e.dataTransfer.types].includes("Files")) e.preventDefault(); });
  addEventListener("drop", async (e) => {
    const files = [...(e.dataTransfer?.files ?? [])];
    if (!files.length || !ready) return;
    e.preventDefault();
    for (const f of files) await addFile(f, f.name).catch((err) => console.warn(`blender: ${err.message}`));
  });
  // The scene lives in this page: ask before it goes.
  addEventListener("beforeunload", (e) => { if (ready && !framed) e.preventDefault(); });

  void boot();
})();
