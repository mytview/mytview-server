//! Updates, through Sparkle: a spike (2026-12-25). Design and findings:
//! `docs/desktop-server-design.md`, "Updates".
//!
//! Sparkle is the update framework most Mac apps outside the App Store use. The app carries it
//! only when `package.sh` is given a feed address and a public key. This file looks for it when
//! the app starts, so an app without it (a development run, the release as it is today) has no
//! menu item and nothing of this runs.
//!
//! What Sparkle does by itself once started:
//!   - on the second start it asks whether to look for updates automatically. Nothing is asked
//!     of any server before the person answers;
//!   - "Check for Updates…" looks now and shows what it finds, in windows of its own;
//!   - an update is downloaded, checked against the public key in Info.plist, and installed by a
//!     helper that asks the app to quit, replaces it and opens it again.
//!
//! That quit is the system's ordinary one. The shell stops the server on it like on any other
//! (`Event::LoopDestroyed` in `main.rs`), so nothing here has to know about the server.
//!
//! Not built yet: holding an update back while somebody is watching (Sparkle asks first, through
//! a delegate this file does not set), and the menu item going grey while a check runs.

use std::ffi::CString;
use std::os::unix::ffi::OsStrExt;
use std::path::PathBuf;

use objc2::msg_send;
use objc2::rc::{Allocated, Retained};
use objc2::runtime::{AnyClass, AnyObject};

pub struct Updater {
    /// Sparkle's `SPUStandardUpdaterController`. It works for as long as this keeps it alive.
    controller: Retained<AnyObject>,
}

/// Where `package.sh` puts Sparkle: beside the program, in the app's `Contents/Frameworks`.
fn framework() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let contents = exe.parent()?.parent()?;
    Some(contents.join("Frameworks/Sparkle.framework/Sparkle")).filter(|file| file.is_file())
}

/// True when this app carries the updater, so the menus can be made before it is started.
pub fn carried() -> bool {
    framework().is_some()
}

impl Updater {
    /// Loads Sparkle and starts it. `Ok(None)` when the app does not carry it. Call on the main
    /// thread once the app has finished launching.
    pub fn start() -> Result<Option<Updater>, String> {
        let Some(file) = framework() else {
            return Ok(None);
        };
        let path =
            CString::new(file.as_os_str().as_bytes()).map_err(|_| "a path with a zero byte")?;
        // SAFETY: loads a library from inside the app, which macOS only accepts when it carries
        // the same signature as the app. The path is a valid C string for the call.
        let handle = unsafe { libc::dlopen(path.as_ptr(), libc::RTLD_NOW | libc::RTLD_GLOBAL) };
        if handle.is_null() {
            return Err(format!("could not load {}", file.display()));
        }
        let class = AnyClass::get(c"SPUStandardUpdaterController")
            .ok_or("Sparkle has no SPUStandardUpdaterController")?;
        let nobody: *const AnyObject = std::ptr::null();
        // SAFETY: the class and the initializer are Sparkle's documented way to set it up in
        // code; both delegates may be nil. The types are the ones its header declares.
        let controller: Option<Retained<AnyObject>> = unsafe {
            let fresh: Allocated<AnyObject> = msg_send![class, alloc];
            msg_send![
                fresh,
                initWithStartingUpdater: true,
                updaterDelegate: nobody,
                userDriverDelegate: nobody,
            ]
        };
        match controller {
            Some(controller) => Ok(Some(Updater { controller })),
            None => Err("Sparkle did not start".into()),
        }
    }

    /// "Check for Updates…": looks now, and says so when there is nothing newer.
    pub fn check(&self) {
        let nobody: *const AnyObject = std::ptr::null();
        // SAFETY: `checkForUpdates:` takes the sender, which may be nil, and returns nothing.
        let _: () = unsafe { msg_send![&*self.controller, checkForUpdates: nobody] };
    }
}
