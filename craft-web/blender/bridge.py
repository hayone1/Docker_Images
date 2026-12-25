# Runs inside the page's Blender (blender-bridge.js passes it with --python-expr). The page writes
# requests to /tmp/craft/req/<id>.json as {method, params}; a timer answers each one in
# /tmp/craft/res/<id>.json as {ok, result | error}. Files the page should hand to the editor are
# listed in the result under "files".
import contextlib
import io
import json
import os
import re
import shutil
import time
import traceback
import zipfile

import bpy

REQ, RES, WORK = "/tmp/craft/req", "/tmp/craft/res", "/work"
AUTOSAVE = "/opfs/home/autosave"
MAX_TEXT = 60_000
IMPORT = {
    "glb": lambda p: bpy.ops.import_scene.gltf(filepath=p),
    "gltf": lambda p: bpy.ops.import_scene.gltf(filepath=p),
    "fbx": lambda p: bpy.ops.wm.fbx_import(filepath=p),
    "obj": lambda p: bpy.ops.wm.obj_import(filepath=p),
    "stl": lambda p: bpy.ops.wm.stl_import(filepath=p),
    "ply": lambda p: bpy.ops.wm.ply_import(filepath=p),
    "svg": lambda p: bpy.ops.import_curve.svg(filepath=p),
}
EXPORT = {
    # Modifiers go into the file, as in the other formats. The exporter drops shape keys when it applies
    # modifiers, so a scene with shape keys keeps them instead.
    "glb": lambda p, sel: bpy.ops.export_scene.gltf(
        filepath=p, export_format="GLB", use_selection=sel,
        export_apply=not any(getattr(o.data, "shape_keys", None) for o in bpy.data.objects)),
    "fbx": lambda p, sel: bpy.ops.export_scene.fbx(filepath=p, use_selection=sel),
    "obj": lambda p, sel: bpy.ops.wm.obj_export(filepath=p, export_selected_objects=sel),
    "stl": lambda p, sel: bpy.ops.wm.stl_export(filepath=p, export_selected_objects=sel),
    "ply": lambda p, sel: bpy.ops.wm.ply_export(filepath=p, export_selected_objects=sel),
}
job = None  # the running animation render: a generator that yields after each frame


def in_work(name, ext=None):
    name = re.sub(r"[^\w.() -]", "_", str(name or "").replace("\\", "/").split("/")[-1]).strip(". ") or "untitled"
    if ext and not name.lower().endswith("." + ext):
        name += "." + ext
    return f"{WORK}/{name}"


def existing(path):
    path = str(path or "")
    for p in (path, in_work(path)):
        if p and os.path.isfile(p):
            return p
    raise FileNotFoundError(f"{path} isn't in Blender's files. Send it first (send_file); it lands in {WORK}.")


def plain(v):
    try:
        json.dumps(v)
        return v
    except (TypeError, ValueError):
        pass
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if hasattr(v, "__iter__") and not isinstance(v, (str, bytes)):
        return [plain(x) for x in list(v)[:2000]]
    return repr(v)


def python(p):
    out = io.StringIO()
    ns = {"bpy": bpy, "__name__": "__craft__"}
    with contextlib.redirect_stdout(out):
        exec(compile(str(p.get("code") or ""), "<agent>", "exec"), ns)
    r = {"result": plain(ns.get("result"))}
    if out.getvalue():
        r["printed"] = out.getvalue()[-MAX_TEXT:]
    return r


def about(o):
    d = {"name": o.name, "type": o.type, "location": [round(x, 4) for x in o.location]}
    if o.parent:
        d["parent"] = o.parent.name
    if o.hide_render:
        d["hide_render"] = True
    return d


def scene_info(p):
    s, r = bpy.context.scene, bpy.context.scene.render
    objects = list(s.objects)
    return {
        "blender": bpy.app.version_string, "scene": s.name, "file": bpy.data.filepath or None, "unsaved": bpy.data.is_dirty,
        "engine": r.engine, "resolution": [r.resolution_x, r.resolution_y, r.resolution_percentage], "fps": r.fps,
        "frames": [s.frame_start, s.frame_end], "frame": s.frame_current, "camera": s.camera.name if s.camera else None,
        "view_transform": s.view_settings.view_transform, "objects": [about(o) for o in objects[:200]], "object_count": len(objects),
        "materials": [m.name for m in bpy.data.materials][:200], "collections": [c.name for c in bpy.data.collections],
        "work_files": sorted(os.listdir(WORK)) if os.path.isdir(WORK) else [],
    }


def object_info(p):
    o = bpy.data.objects[p["name"]]
    d = about(o)
    d.update(rotation=[round(x, 4) for x in o.rotation_euler], scale=[round(x, 4) for x in o.scale],
             dimensions=[round(x, 4) for x in o.dimensions], modifiers=[[m.name, m.type] for m in o.modifiers],
             materials=[m.material.name for m in o.material_slots if m.material], constraints=[c.type for c in o.constraints],
             animated=bool(o.animation_data and o.animation_data.action))
    if o.type == "MESH":
        d["mesh"] = {"verts": len(o.data.vertices), "faces": len(o.data.polygons), "tris": sum(len(f.vertices) - 2 for f in o.data.polygons),
                     "ngons": sum(len(f.vertices) > 4 for f in o.data.polygons), "uv_layers": [u.name for u in o.data.uv_layers]}
    return d


@contextlib.contextmanager
def settings(p):
    """The render settings of one request; the scene keeps its own."""
    s, r = bpy.context.scene, bpy.context.scene.render
    im = r.image_settings
    keep = [(o, k, getattr(o, k)) for o, k in ((r, "engine"), (r, "resolution_x"), (r, "resolution_y"), (r, "resolution_percentage"),
                                              (r, "filepath"), (r, "film_transparent"), (im, "file_format"), (im, "color_mode"),
                                              (s.cycles, "samples"), (s.cycles, "device"), (s.eevee, "taa_render_samples"))]
    frame = s.frame_current
    try:
        if p.get("engine"):
            r.engine = {"eevee": "BLENDER_EEVEE", "cycles": "CYCLES", "workbench": "BLENDER_WORKBENCH"}.get(str(p["engine"]).lower(), p["engine"])
        if p.get("width"):
            r.resolution_x, r.resolution_percentage = int(p["width"]), 100
        if p.get("height"):
            r.resolution_y, r.resolution_percentage = int(p["height"]), 100
        if p.get("transparent") is not None:
            r.film_transparent = bool(p["transparent"])
        if p.get("samples"):
            s.cycles.samples = s.eevee.taa_render_samples = int(p["samples"])
        s.cycles.device = "CPU"
        im.file_format, im.color_mode = "PNG", "RGBA" if r.film_transparent else "RGB"
        yield s
    finally:
        for o, k, v in reversed(keep):
            with contextlib.suppress(Exception):
                setattr(o, k, v)
        s.frame_set(frame)


def need_camera(s):
    if not s.camera:
        raise RuntimeError("The scene has no camera. Add one, and set bpy.context.scene.camera.")


def render(p):
    with settings(p) as s:
        need_camera(s)
        if p.get("frame") is not None:
            s.frame_set(int(p["frame"]))
        path = in_work(p.get("name") or "render", "png")
        s.render.filepath = path
        t = time.time()
        bpy.ops.render.render(write_still=True)
        return {"files": [path], "image": path, "engine": s.render.engine, "seconds": round(time.time() - t, 2),
                "size": [s.render.resolution_x, s.render.resolution_y]}


def screenshot(p):
    window = bpy.context.window_manager.windows[0]
    area = next((a for a in window.screen.areas if a.type == "VIEW_3D"), None)
    if not area:
        raise RuntimeError("No 3D viewport is open in this Blender window.")
    region = next(x for x in area.regions if x.type == "WINDOW")
    with settings({"width": p.get("width") or 960, "height": p.get("height") or 540}) as s:
        camera = p.get("view") == "camera"
        if camera:
            need_camera(s)
        path = "/tmp/craft/shot.png"
        s.render.filepath = path
        with bpy.context.temp_override(window=window, area=area, region=region):
            bpy.ops.render.opengl(write_still=True, view_context=not camera)
    return {"image": path}


def animation(p, state):
    with settings(p) as s:
        need_camera(s)
        first, last = int(p.get("start") or s.frame_start), int(p.get("end") or s.frame_end)
        frames = range(first, last + 1, max(1, int(p.get("step") or 1)))
        name = os.path.basename(in_work(p.get("name") or "frames")).removesuffix(".zip")
        state.update(name=name, total=len(frames), done=0, started=time.time(), fps=s.render.fps, state="rendering")
        target = in_work(name, "zip")
        with zipfile.ZipFile(target, "w", zipfile.ZIP_STORED) as z:
            for n, f in enumerate(frames, 1):
                s.frame_set(f)
                path = "/tmp/craft/frame.png"
                s.render.filepath = path
                bpy.ops.render.render(write_still=True)
                z.write(path, f"{name}/{n:05d}.png")
                state.update(done=n, seconds=round(time.time() - state["started"], 1))
                yield
        state.update(state="done", files=[target])


status = {"state": "none"}


def render_animation(p):
    global job, status
    if job:
        raise RuntimeError("An animation is already rendering. Follow it with render_status, or stop it.")
    status = {}
    job = animation(p, status)
    step_job()
    return status


def render_status(p):
    global job
    if p.get("stop") and job:
        job.close()
        job = None
        status["state"] = "stopped"
    return status


def step_job():
    global job
    try:
        next(job)
    except StopIteration:
        job = None
    except Exception as e:
        job = None
        status.update(state="failed", error=f"{type(e).__name__}: {e}")


def open_file(p):
    path = existing(p.get("path"))
    ext = path.rsplit(".", 1)[-1].lower()
    if ext == "blend":
        bpy.ops.wm.open_mainfile(filepath=path, load_ui=False)
        return {"opened": path, "objects": len(bpy.context.scene.objects)}
    if ext not in IMPORT:
        return {"path": path, "note": "Kept in Blender's files. Load it by this path, for example with bpy.data.images.load(path)."}
    before = set(bpy.data.objects)
    IMPORT[ext](path)
    return {"imported": path, "objects": [about(o) for o in bpy.data.objects if o not in before][:200]}


def save(p):
    path = in_work(p.get("name") or os.path.basename(bpy.data.filepath) or "untitled", "blend")
    if p.get("pack", True):
        with contextlib.suppress(RuntimeError):
            bpy.ops.file.pack_all()
    bpy.ops.wm.save_as_mainfile(filepath=path)
    return {"files": [path]}


def export(p):
    name = str(p.get("name") or "model.glb")
    ext = str(p.get("format") or (name.rsplit(".", 1)[-1] if "." in name else "glb")).lower()
    if ext not in EXPORT:
        raise ValueError(f"Can't export {ext}. Formats: {', '.join(EXPORT)}.")
    path = in_work(name, ext)
    EXPORT[ext](path, bool(p.get("selected")))
    return {"files": [path]}


METHODS = {f.__name__: f for f in (python, scene_info, object_info, render, screenshot, render_animation, render_status, open_file, save, export)}


def answer(name):
    with open(f"{REQ}/{name}", encoding="utf-8") as f:
        msg = json.load(f)
    os.remove(f"{REQ}/{name}")
    try:
        fn = METHODS.get(msg.get("method"))
        if not fn:
            raise ValueError(f"unknown method: {msg.get('method')}")
        reply = {"ok": True, "result": fn(msg.get("params") or {})}
        if msg.get("method") in ("python", "open_file"):
            with contextlib.suppress(Exception):
                bpy.ops.ed.undo_push(message="AI agent")
    except BaseException as e:  # SystemExit from the agent's code must not end Blender
        trace = traceback.format_exc().split('File "<agent>"', 1)
        reply = {"ok": False, "error": (f"{type(e).__name__}: {e}" + (f'\nFile "<agent>"{trace[1]}' if len(trace) > 1 else ""))[:MAX_TEXT]}
    with open(f"{RES}/{name}.part", "w", encoding="utf-8") as f:
        json.dump(reply, f, default=repr)
    os.rename(f"{RES}/{name}.part", f"{RES}/{name}")


def tick():
    try:
        names = sorted(n for n in os.listdir(REQ) if n.endswith(".json"))
        if names:
            answer(names[0])
            return 0.01
        if job:
            step_job()
            return 0.01
    except Exception:
        traceback.print_exc()
    return 0.1


for d in (REQ, RES, WORK, AUTOSAVE):
    os.makedirs(d, exist_ok=True)
# Auto-saves go to the browser's storage, so File > Recover > Auto Save works after a reload.
bpy.context.preferences.filepaths.temporary_directory = AUTOSAVE
# Each run leaves a blender_* folder there; drop those of earlier days.
for d in os.scandir(AUTOSAVE):
    if d.is_dir() and d.name.startswith("blender_") and time.time() - d.stat().st_mtime > 86_400:
        shutil.rmtree(d.path, ignore_errors=True)
bpy.context.preferences.view.show_splash = False
# EEVEE in this build (blender8-1) leaves out every light, so a new scene starts with Cycles.
for scene in bpy.data.scenes:
    scene.render.engine = "CYCLES"
    scene.cycles.samples = 64
bpy.app.timers.register(tick, persistent=True)
print("CRAFT_BRIDGE_READY")
