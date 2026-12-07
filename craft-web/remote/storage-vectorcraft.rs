//! Page storage through `window.craftStorage` (craft-storage.js): File › Open offers the places
//! the page lends next to this device, a document opened from a place keeps its `cloud:` path so
//! Save writes it back, and other downloads (Save As, exports) ask where to go.
//!
//! Since 0.25, File › Open asks the host's file service (craft's `Files`), not `Services`:
//! [`PageFiles`] wraps the browser's service and asks craft-storage first.

use std::cell::RefCell;
use std::path::{Path, PathBuf};
use std::rc::Rc;
use std::sync::{Arc, Mutex, MutexGuard};

use craft::host::{FileError, Files, PendingPick, PickId, PickKind, PickRequest, Picked, WriteIntent};
use craft::platform::browser_files::BrowserFiles;
use vectorcraft_ui_egui::Services;
use wasm_bindgen::JsValue;
use wasm_bindgen_futures::JsFuture;

fn storage() -> Option<JsValue> {
    let window: JsValue = web_sys::window()?.into();
    let storage = js_sys::Reflect::get(&window, &"craftStorage".into()).ok()?;
    (!storage.is_undefined()).then_some(storage)
}

async fn call(method: &str, args: &[JsValue]) -> Result<JsValue, JsValue> {
    let storage = storage().ok_or(JsValue::NULL)?;
    let f: js_sys::Function = js_sys::Reflect::get(&storage, &method.into())?.into();
    let promise: js_sys::Promise = f.apply(&storage, &args.iter().collect::<js_sys::Array>())?.into();
    JsFuture::from(promise).await
}

fn write(path: String, bytes: &[u8]) {
    let args = [JsValue::from(path), js_sys::Uint8Array::from(bytes).into()];
    wasm_bindgen_futures::spawn_local(async move {
        let _ = call("write", &args).await;
    });
}

/// Tickets of the picks craft-storage answers are numbered from here, clear of the browser
/// service's own tickets.
const PAGE_TICKETS: u64 = 1 << 62;

enum Ticket {
    /// craft-storage's chooser is open.
    Asking(PickRequest),
    /// The user chose this device: the browser service's ticket answers.
    Device(PickId),
    Answered(Picked),
    /// Dropped while craft-storage's chooser was open.
    Forgotten,
}

#[derive(Default)]
struct Tickets {
    next: u64,
    open: Vec<(PickId, Ticket)>,
}

fn lock(tickets: &Mutex<Tickets>) -> MutexGuard<'_, Tickets> {
    tickets.lock().unwrap_or_else(|e| e.into_inner())
}

/// The browser's file service, with File › Open offering craft-storage's places first. A file
/// picked from a place opens under its `cloud:` path.
pub struct PageFiles {
    device: Arc<BrowserFiles>,
    tickets: Arc<Mutex<Tickets>>,
    ctx: egui::Context,
}

impl PageFiles {
    pub fn new(device: BrowserFiles, ctx: egui::Context) -> Self {
        Self { device: Arc::new(device), tickets: Arc::default(), ctx }
    }
}

impl Files for PageFiles {
    fn pick(&self, request: PickRequest) -> PickId {
        if !matches!(request.kind, PickKind::Open | PickKind::OpenMany) || storage().is_none() {
            return self.device.pick(request);
        }
        let id = {
            let mut tickets = lock(&self.tickets);
            tickets.next += 1;
            let id = PickId(PAGE_TICKETS + tickets.next);
            tickets.open.push((id, Ticket::Asking(request.clone())));
            id
        };
        let (device, tickets, ctx) = (self.device.clone(), self.tickets.clone(), self.ctx.clone());
        wasm_bindgen_futures::spawn_local(async move {
            let answer = match call("chooseOpen", &[JsValue::NULL]).await {
                Ok(c) if c.is_null() => Ticket::Answered(Picked::Cancelled),
                Ok(c) if c.is_object() => {
                    let path = js_sys::Reflect::get(&c, &"path".into()).ok().and_then(|p| p.as_string()).unwrap_or_default();
                    let bytes = js_sys::Reflect::get(&c, &"bytes".into()).map(|b| js_sys::Uint8Array::new(&b).to_vec()).unwrap_or_default();
                    Ticket::Answered(Picked::Contents(vec![(path, bytes)]))
                }
                // This device, or craft-storage failed: the browser's own picker.
                _ => Ticket::Device(device.pick(request)),
            };
            let mut tickets = lock(&tickets);
            if let Some(at) = tickets.open.iter().position(|(t, _)| *t == id) {
                if matches!(tickets.open[at].1, Ticket::Forgotten) {
                    if let Ticket::Device(d) = answer {
                        device.forget(d);
                    }
                    tickets.open.remove(at);
                } else {
                    tickets.open[at].1 = answer;
                }
            }
            ctx.request_repaint();
        });
        id
    }

    fn take_answer(&self, id: PickId) -> Option<Picked> {
        if id.0 < PAGE_TICKETS {
            return self.device.take_answer(id);
        }
        let mut tickets = lock(&self.tickets);
        let at = tickets.open.iter().position(|(t, _)| *t == id)?;
        let picked = match &tickets.open[at].1 {
            Ticket::Answered(picked) => picked.clone(),
            Ticket::Device(d) => self.device.take_answer(*d)?,
            Ticket::Asking(_) | Ticket::Forgotten => return None,
        };
        tickets.open.remove(at);
        Some(picked)
    }

    fn forget(&self, id: PickId) {
        if id.0 < PAGE_TICKETS {
            return self.device.forget(id);
        }
        let mut tickets = lock(&self.tickets);
        let Some(at) = tickets.open.iter().position(|(t, _)| *t == id) else { return };
        match tickets.open[at].1 {
            Ticket::Asking(_) => tickets.open[at].1 = Ticket::Forgotten,
            Ticket::Device(d) => {
                self.device.forget(d);
                tickets.open.remove(at);
            }
            Ticket::Answered(_) | Ticket::Forgotten => {
                tickets.open.remove(at);
            }
        }
    }

    fn pending_pick(&self) -> Option<PendingPick> {
        let asking = lock(&self.tickets).open.iter().find_map(|(_, t)| match t {
            Ticket::Asking(request) => Some(PendingPick { request: request.clone(), sheet: false }),
            _ => None,
        });
        asking.or_else(|| self.device.pending_pick())
    }

    fn read_metadata(&self, path: &Path) -> Result<(bool, u64), FileError> {
        self.device.read_metadata(path)
    }

    fn read(&self, path: &Path) -> Result<Vec<u8>, FileError> {
        self.device.read(path)
    }

    fn write(&self, path: &Path, bytes: &[u8], intent: WriteIntent) -> Result<bool, FileError> {
        self.device.write(path, bytes, intent)
    }

    fn exists(&self, path: &Path) -> bool {
        self.device.exists(path)
    }

    fn last_folder(&self, purpose: &str) -> Option<PathBuf> {
        self.device.last_folder(purpose)
    }

    fn save(&self, request: PickRequest, bytes: Vec<u8>) -> PickId {
        self.device.save(request, bytes)
    }

    fn can_pick(&self) -> bool {
        self.device.can_pick()
    }

    fn browser_saves(&self) -> bool {
        self.device.browser_saves()
    }

    fn saves_to_page(&self) -> bool {
        self.device.saves_to_page()
    }

    fn answer_next(&self, picked: Picked) -> Result<(), FileError> {
        self.device.answer_next(picked)
    }
}

/// Saves and downloads: a `cloud:` document is written back to its place, other downloads ask
/// craft-storage where to go.
pub fn install(services: &mut Services) {
    let Some(device_download) = services.download.take() else { return };
    let device_download = Rc::new(RefCell::new(device_download));
    services.download = Some(Box::new(move |name: &str, bytes: &[u8]| {
        if name.starts_with("cloud:") {
            write(name.to_string(), bytes);
            return Ok(());
        }
        if storage().is_none() {
            return (device_download.borrow_mut())(name, bytes);
        }
        let (device_download, name, bytes) = (device_download.clone(), name.to_string(), bytes.to_vec());
        wasm_bindgen_futures::spawn_local(async move {
            match call("chooseSave", &[name.clone().into()]).await {
                Ok(c) if c.is_null() => {}
                Ok(c) if c.as_string().is_some_and(|p| p.starts_with("cloud:")) => write(c.as_string().unwrap_or_default(), &bytes),
                _ => {
                    let _ = (device_download.borrow_mut())(&name, &bytes);
                }
            }
        });
        Ok(())
    }));
}
