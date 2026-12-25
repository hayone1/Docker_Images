"""Patch a craft web app for the remote images: python3 patch.py <app> <checkout>.

Adds `window.craftRemote` (remote.rs) where the app has no page API of its own, and page
storage (storage.rs, `window.craftStorage`) where supported. filmcraft, effectcraft and vectorcraft (0.16+) already
publish `window.<app>.request`. photocraft 0.24 made its control channel desktop only, so
CONTROL_GATES puts it back into the browser build first.
"""
import pathlib
import re
import sys

WASM = '#[cfg(target_arch = "wasm32")]\n'
# app: (file declaring `mod web;`, text of the one web.rs line to add the hook after, hook)
REMOTE = {
    "lightcraft": (
        "src/lib.rs",
        "let mut app = LightcraftApp::new(session, services)",
        # with_control keeps CPU copies of photo textures for headless screenshots; not on the web
        "        app = app.with_control(crate::remote::install(&cc.egui_ctx));\n"
        "        app.renderer.keep_pixels = false;\n",
    ),
    "photocraft": (
        "src/main.rs",
        "let mut app = PhotocraftApp::with_context(",
        "                    app = app.with_control(crate::remote::install(&cc.egui_ctx));\n",
    ),
}
# photocraft 0.24 compiles its control channel (crates/ui-egui/src/control.rs) for the desktop only,
# though craft's side of it still builds for the browser. These are the gates to lift, as
# (file under crates/ui-egui/src, text of the line each gate guards, how many of them).
DESKTOP_ONLY = '#[cfg(not(target_arch = "wasm32"))]'
CONTROL_GATES = [
    ("lib.rs", "pub mod control;", 1),
    ("lib.rs", "pub use control::{ControlRequest, ControlResponse};", 1),
    ("lib.rs", "control: Option<craft::automation::ControlChannel>,", 1),
    ("lib.rs", "input_queued_for: Option<InputTarget>,", 1),
    ("lib.rs", "struct InputTarget {", 1),
    ("app.rs", "mod control;", 1),
    ("app.rs", "control: None,", 1),
    ("app.rs", "input_queued_for: None,", 1),
    ("app.rs", "self.close_control();", 1),
    ("app.rs", "self.withdraw_stale_input(ctx);", 1),
    ("app/frame.rs", "self.drain_control(ctx);", 1),
    ("app/frame.rs", "let capture_unissued = self.poll_captures(ctx);", 1),
    ("app/frame.rs", "self.note_capture_pass(&ctx);", 1),
    ("app/frame.rs", "if self.input_queued_for.is_some()", 1),
    ("app/frame.rs", "self.poll_input(&ctx);", 1),
    ("app/frame.rs", "self.issue_captures(&ctx);", 1),
    ("dialogs.rs", "if app.automation_input", 2),
    ("dialogs/camera_raw_ui/menu.rs", "use super::{dismiss, take_with};", 1),
    ("dialogs/camera_raw_ui/menu.rs", "let request = workspace_request;", 1),
    ("dialogs/camera_raw_ui/menu.rs", "fn workspace_request(", 1),
    ("dialogs/wide_angle_ui.rs", "let request = workspace_request;", 1),
    ("dialogs/wide_angle_ui.rs", "fn workspace_request(", 1),
    ("dialogs/distort_ui.rs", "fn workspace_open(", 1),
    ("dialogs/distort_ui.rs", "let hosted = ", 1),
    ("dialogs/distort_ui.rs", "if ui.is_some() && workspace_open(app, id) => ", 5),
]
# The browser's stand-ins for the gated lines above, and a gated block: (file, old text, new text).
CONTROL_STAND_INS = [
    (
        "jobs_ui.rs",
        f"    {DESKTOP_ONLY}\n    {{\n        use craft::automation::control::result_reply;\n",
        "    {\n        use craft::automation::control::result_reply;\n",
    ),
    # The link to the ArtCraft Launcher and its agents switch: a browser tab has neither.
    ("control/inspect.rs", "fn agent_link_json(", f"{DESKTOP_ONLY}\nfn agent_link_json("),
    ("control/inspect.rs", '"agentLink": agent_link_json(app),', '"agentLink": Value::Null,'),
    ("app/frame.rs", '        #[cfg(target_arch = "wasm32")]\n        let capture_unissued = false;\n', ""),
    *(
        (f"dialogs/{name}", old, new)
        for name in ("camera_raw_ui/menu.rs", "wide_angle_ui.rs")
        for old, new in (
            ('    #[cfg(target_arch = "wasm32")]\n    let request = browser_workspace_request;\n', ""),
            ('#[cfg(any(target_arch = "wasm32", test))]\nfn browser_workspace_request(', "#[cfg(test)]\nfn browser_workspace_request("),
        )
    ),
]
# app: (file declaring `mod web;`, [(file, old text or pattern, new)])
STORAGE = {
    "photocraft": (
        "apps/photocraft-web/src/main.rs",
        [
            (
                "apps/photocraft-web/src/web.rs",
                # 0.24 builds the services on their own line, before the app.
                re.compile(r"(let mut services = services\(inbox\.clone\(\), .*\);)$", re.M),
                r"\1 crate::storage::install(&mut services);",
            ),
            # A file picked from the cloud opens with its cloud: path, so Save writes it back.
            (
                "crates/ui-egui/src/file_dialog.rs",
                "            if let Err(e) = self.open_bytes(&name, &bytes) {",
                '            let cloud = name.starts_with("cloud:").then_some(name.as_str());\n'
                "            if let Err(e) = self.open_bytes_from(cloud.and_then(|p| p.rsplit('/').next()).unwrap_or(&name), &bytes, cloud) {",
            ),
            # A page's write ends after the app's call, and can fail then. The app's own Save keeps
            # the document unsaved for that (write_unconfirmed); do the same for app.save.
            (
                "crates/ui-egui/src/app/files.rs",
                "        let (doc, revision) = (state.doc.id, state.revision);\n",
                "        let revision = saved_revision_after_write(!self.services.write_unconfirmed, state.revision, state.saved_revision);\n"
                "        let doc = state.doc.id;\n",
            ),
        ],
    ),
    "vectorcraft": (
        "apps/vectorcraft-web/src/main.rs",
        [
            (
                "apps/vectorcraft-web/src/web.rs",
                # 0.18 added a stylus argument, so match whatever follows the inbox; 0.24's
                # rustfmt puts the call on the next line; 0.27 declares it `let mut`.
                re.compile(r"let (?:mut )?services =\s*(services\(host\.inbox\.clone\(\), .*\));$", re.M),
                r"let mut services = \1; crate::storage::install(&mut services);",
            ),
            # 0.25: File › Open asks the host's file service.
            (
                "apps/vectorcraft-web/src/web.rs",
                ".files(Arc::new(files))",
                ".files(Arc::new(crate::storage::PageFiles::new(files, ctx.clone())))",
            ),
            # 0.25 opens arrived files through io::open_bytes_reporting; 0.27 moved its body to
            # open_bytes_reporting_at, which takes the path the document saves back to.
            (
                "crates/ui-egui/src/io/open.rs",
                "    open_bytes_reporting_at(app, name, bytes, None);",
                '    let cloud = name.starts_with("cloud:").then(|| name.to_string());\n'
                "    let name = name.rsplit('/').next().filter(|_| cloud.is_some()).unwrap_or(name);\n"
                "    open_bytes_reporting_at(app, name, bytes, cloud);",
            ),
            (
                "crates/ui-egui/src/io/save.rs",
                "dl(&fileio::file_name(path), bytes);",
                'dl(&if path.starts_with("cloud:") { path.to_string() } else { fileio::file_name(path) }, bytes);',
            ),
        ],
    ),
}


def edit(path, old, new):
    body = path.read_text(encoding="utf-8")
    if isinstance(old, re.Pattern):
        body, n = old.subn(new, body)
    else:
        n = body.count(old)
        body = body.replace(old, new)
    if n != 1:
        sys.exit(f"patch.py: {path} no longer matches:\n{getattr(old, 'pattern', old)}")
    path.write_text(body, encoding="utf-8")


def after_line(path, needle, hook):
    lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
    found = [i for i, line in enumerate(lines) if needle in line]
    if len(found) != 1:
        sys.exit(f"patch.py: {path} no longer has one line with:\n{needle}")
    lines.insert(found[0] + 1, hook)
    path.write_text("".join(lines), encoding="utf-8")


def ungate(path, needle, count):
    """Remove the desktop-only gate from the `count` lines that hold `needle`."""
    lines = path.read_text(encoding="utf-8").splitlines(keepends=True)
    gates = []
    for i, line in enumerate(lines):
        if line.strip() != DESKTOP_ONLY:
            continue
        # Other attributes and comments may stand between the gate and its line.
        guarded = next((line for line in lines[i + 1 :] if not line.lstrip().startswith(("#[", "//"))), "")
        if needle in guarded:
            gates.append(i)
    if len(gates) != count:
        sys.exit(f"patch.py: {path} has {len(gates)} desktop-only gates, not {count}, on:\n{needle}")
    path.write_text("".join(line for i, line in enumerate(lines) if i not in gates), encoding="utf-8")


def add_module(root, crate, mod_file, name, ui):
    here = pathlib.Path(__file__).parent
    template = here / f"{name}-{crate.name.removesuffix('-web')}.rs"
    source = (template if template.exists() else here / f"{name}.rs").read_text(encoding="utf-8").replace("__UI__", ui)
    (crate / "src" / f"{name}.rs").write_text(source, encoding="utf-8")
    edit(root / mod_file, WASM + "mod web;\n", WASM + "mod web;\n" + WASM + f"mod {name};\n")


app, root = sys.argv[1], pathlib.Path(sys.argv[2])
crate = root / "apps" / f"{app}-web"
ui = f"{app}_ui_egui"
if app == "photocraft":
    source = root / "crates/ui-egui/src"
    for file, needle, count in CONTROL_GATES:
        ungate(source / file, needle, count)
    for file, old, new in CONTROL_STAND_INS:
        edit(source / file, old, new)
if app in REMOTE:
    mod_file, needle, hook = REMOTE[app]
    add_module(root, crate, f"apps/{app}-web/{mod_file}", "remote", ui)
    after_line(crate / "src/web.rs", needle, hook)
    cargo = crate / "Cargo.toml"
    if "\nserde_json" not in cargo.read_text(encoding="utf-8").split("[dev-dependencies]")[0]:
        edit(cargo, "[dependencies]\n", "[dependencies]\nserde_json = { workspace = true }\n")
if app in STORAGE:
    mod_file, edits = STORAGE[app]
    add_module(root, crate, mod_file, "storage", ui)
    for file, old, new in edits:
        edit(root / file, old, new)
