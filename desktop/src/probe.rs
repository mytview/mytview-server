//! A test hook for the app's window. Compiled only with `--features probe`, never into a release.
//!
//! A test cannot click in a web view, and the system's web view has no remote control a script can
//! drive. So a test leaves a command in a folder (`MYTVIEW_PROBE_DIR`) and this module carries it
//! out in the page and writes the answer beside it:
//!
//! ```text
//! cmd.json      {"id": "a1", "eval": "document.title"}       ->  out-a1.json  the value, as JSON
//!               {"id": "a2", "load": "http://127.0.0.1:…/"}  ->  out-a2.json  "ok"
//!               {"id": "a3", "menu": "win.back"}             ->  out-a3.json  "ok"
//!               {"id": "a4", "window": "close"}  (or "open") ->  out-a4.json  "ok"
//!               {"id": "a5", "menu": "app.updates"}          ->  out-a5.json  "ok"   (an item
//!                                                 of the app's menus or of the menu bar icon's,
//!                                                 by its id, as if it was chosen)
//!               {"id": "a8", "state": "now"}                 ->  out-a8.json  what the shell
//!                                                 thinks: {"icon", "window", "url", "app"}
//!                                                 ("icon": the menu bar icon is meant to be
//!                                                 there; "app": what the app's own page draws)
//!               {"id": "a6", "native": "list"}               ->  out-a6.json  the app's windows
//!                                                 that are not the web view, with the titles of
//!                                                 their buttons and their texts
//!               {"id": "a7", "press": "Install Update"}      ->  out-a7.json  "ok"   (a button
//!                                                 in one of those windows, by its title)
//! said.log      one line for each `window.ipc.postMessage(text)` the page makes: how a script
//!               that has to wait (for a video to start, say) reports what it found
//! window.json   {"number": 1234} once the window exists, the number `screencapture -l` takes
//! ```
//!
//! With the folder set, the app runs with its window (the App look of `shell.rs`), the window
//! stays behind whatever the person is doing, no menu bar icon is made, and nothing is opened in
//! the person's browser.
//!
//! The last two are for the updater's windows (`updates.rs`), which are Sparkle's own and not web
//! pages. They are read and pressed from inside the app, so the update test needs no permission
//! to control the computer and runs with the screen locked.

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use crate::window::MainWindow;

pub struct Probe {
    dir: PathBuf,
    announced: bool,
}

/// What a command asks of the event loop, which owns the window.
pub enum Wants {
    /// As if the person closed the window.
    Close,
    /// As if the person chose "Open MytView".
    Open,
    /// As if the person chose this item of the app's menus or of the menu bar icon's.
    Menu(String),
    /// Write what the shell thinks to this file.
    State(PathBuf),
}

impl Probe {
    pub fn from_env() -> Option<Probe> {
        let dir = PathBuf::from(std::env::var_os("MYTVIEW_PROBE_DIR")?);
        fs::create_dir_all(&dir).ok()?;
        Some(Probe {
            dir,
            announced: false,
        })
    }

    /// Called a couple of times a second, with the window when there is one.
    pub fn tick(&mut self, window: Option<&mut MainWindow>) -> Option<Wants> {
        if !self.announced && window.is_some() {
            self.announced = true;
            #[cfg(target_os = "macos")]
            if let Some(window) = window.as_deref() {
                put(
                    &self.dir.join("window.json"),
                    &serde_json::json!({ "number": window.number() }).to_string(),
                );
            }
        }

        let file = self.dir.join("cmd.json");
        let bytes = fs::read(&file).ok()?;
        let _ = fs::remove_file(&file);
        let command = serde_json::from_slice::<serde_json::Value>(&bytes).ok()?;
        let text = |key: &str| command.get(key).and_then(|v| v.as_str());
        let out = self
            .dir
            .join(format!("out-{}.json", text("id").unwrap_or("x")));
        let answer = |result: Result<(), String>| match result {
            Ok(()) => "\"ok\"".to_owned(),
            Err(reason) => serde_json::json!({ "error": reason }).to_string(),
        };

        match text("window") {
            Some("close") => {
                put(&out, &answer(Ok(())));
                return Some(Wants::Close);
            }
            Some("open") => {
                put(&out, &answer(Ok(())));
                return Some(Wants::Open);
            }
            _ => {}
        }
        // What does not need the web view: everything but the window's own commands.
        if let Some(id) = text("menu").filter(|id| *id == "win.browser" || !id.starts_with("win."))
        {
            put(&out, &answer(Ok(())));
            return Some(Wants::Menu(id.to_owned()));
        }
        if text("state").is_some() {
            return Some(Wants::State(out));
        }
        #[cfg(target_os = "macos")]
        if text("native").is_some() {
            put(&out, &native::list().to_string());
            return None;
        }
        #[cfg(target_os = "macos")]
        if let Some(title) = text("press") {
            put(&out, &answer(native::press(title)));
            return None;
        }
        let Some(window) = window else {
            put(&out, &answer(Err("there is no window".into())));
            return None;
        };
        if let Some(script) = text("eval") {
            let target = out.clone();
            if let Err(reason) = window.eval(script, move |json| put(&target, &json)) {
                put(&out, &answer(Err(reason)));
            }
        } else if let Some(url) = text("load") {
            put(&out, &answer(window.load(url)));
        } else if let Some(id) = text("menu") {
            let known = window.command(id);
            put(
                &out,
                &answer(known.then_some(()).ok_or("not a window command".into())),
            );
        }
        None
    }

    pub fn said(&self, text: &str) {
        if let Ok(mut file) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.dir.join("said.log"))
        {
            let _ = writeln!(file, "{}", text.replace('\n', " "));
        }
    }

    pub fn window_closed(&mut self) {
        self.announced = false;
        let _ = fs::remove_file(self.dir.join("window.json"));
    }
}

/// Written beside and renamed, so the test never reads half an answer.
pub fn put(path: &Path, text: &str) {
    let tmp = path.with_extension("tmp");
    if fs::write(&tmp, text).is_ok() {
        let _ = fs::rename(&tmp, path);
    }
}

/// The app's windows that are not the web view: Sparkle's. AppKit is asked directly.
#[cfg(target_os = "macos")]
mod native {
    use objc2::rc::Retained;
    use objc2::runtime::{AnyClass, AnyObject};
    use objc2::{class, msg_send, sel};
    use objc2_foundation::{NSArray, NSString};

    #[derive(Default)]
    struct Found {
        buttons: Vec<(String, bool, Retained<AnyObject>)>,
        texts: Vec<String>,
    }

    fn is_a(object: &AnyObject, class: &AnyClass) -> bool {
        // SAFETY: every Objective-C object answers `isKindOfClass:` with a BOOL.
        unsafe { msg_send![object, isKindOfClass: class] }
    }

    fn each(array: &NSArray<AnyObject>, mut visit: impl FnMut(&AnyObject)) {
        for index in 0..array.count() {
            visit(&array.objectAtIndex(index));
        }
    }

    /// Collects the buttons and the texts under one view, leaving out what is hidden.
    fn walk(view: &AnyObject, found: &mut Found) {
        // SAFETY: `view` is an NSView; these are its methods and those of the two subclasses
        // asked for by name, with the types AppKit declares.
        unsafe {
            let hidden: bool = msg_send![view, isHidden];
            if hidden {
                return;
            }
            if is_a(view, class!(NSButton)) {
                let title: Retained<NSString> = msg_send![view, title];
                let enabled: bool = msg_send![view, isEnabled];
                let own: Retained<AnyObject> =
                    Retained::retain(std::ptr::from_ref(view).cast_mut())
                        .expect("a view that is not nil");
                found.buttons.push((title.to_string(), enabled, own));
            } else if is_a(view, class!(NSTextField)) {
                let value: Retained<NSString> = msg_send![view, stringValue];
                let value = value.to_string();
                if !value.trim().is_empty() {
                    found.texts.push(value);
                }
            }
            let subviews: Retained<NSArray<AnyObject>> = msg_send![view, subviews];
            each(&subviews, |sub| walk(sub, found));
        }
    }

    /// Every visible window of the app with a title, its buttons and its texts.
    fn windows() -> Vec<(String, Found)> {
        let mut all = Vec::new();
        // SAFETY: called on the main thread (the event loop's); the methods are NSApplication's
        // and NSWindow's.
        unsafe {
            let app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
            let windows: Retained<NSArray<AnyObject>> = msg_send![&*app, windows];
            each(&windows, |window| {
                let visible: bool = msg_send![window, isVisible];
                let content: Option<Retained<AnyObject>> = msg_send![window, contentView];
                let (true, Some(content)) = (visible, content) else {
                    return;
                };
                let title: Retained<NSString> = msg_send![window, title];
                let mut found = Found::default();
                walk(&content, &mut found);
                all.push((title.to_string(), found));
            });
        }
        all
    }

    /// The windows that have a button or a text: the web view's window has neither.
    pub fn list() -> serde_json::Value {
        windows()
            .into_iter()
            .filter(|(_, found)| !found.buttons.is_empty() || !found.texts.is_empty())
            .map(|(title, found)| {
                serde_json::json!({
                    "title": title,
                    "texts": found.texts,
                    "buttons": found.buttons.iter()
                        .map(|(title, enabled, _)| serde_json::json!({ "title": title, "enabled": enabled }))
                        .collect::<Vec<_>>(),
                })
            })
            .collect()
    }

    /// Presses the first button with this title that can be pressed, as a click would.
    pub fn press(title: &str) -> Result<(), String> {
        for (_, found) in windows() {
            for (name, enabled, button) in found.buttons {
                if name == title && enabled {
                    let nobody: *const AnyObject = std::ptr::null();
                    // Queued, not called: `performClick:` waits a moment for the button to look
                    // pressed, and this runs inside the event loop's handler. An order to quit
                    // that arrives during that wait (what "Install and Relaunch" brings) finds
                    // the handler busy and the app never ends (measured 2026-12-25, in the
                    // design document). Queued, the press happens once the handler has
                    // returned, which is where a real click happens.
                    // SAFETY: NSObject's method; the selector is NSButton's, takes the sender
                    // and returns nothing.
                    let _: () = unsafe {
                        msg_send![
                            &*button,
                            performSelectorOnMainThread: sel!(performClick:),
                            withObject: nobody,
                            waitUntilDone: false,
                        ]
                    };
                    return Ok(());
                }
            }
        }
        Err(format!("no button \"{title}\" to press"))
    }
}
