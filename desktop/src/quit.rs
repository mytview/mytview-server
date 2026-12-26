//! What "Quit" means for an app whose server outlives its window (macOS).
//!
//! In the look where the app is a window in the Dock and the server an icon in the menu bar
//! (`shell.rs`), quitting the app takes the window and the Dock icon away and leaves the server
//! running. Cmd-Q and the menu's Quit are items of ours and never reach the system. The Dock's own
//! Quit (and Cmd-Tab's Q, which the Dock also sends) does: it asks the app to terminate, and
//! without this file the app would end and take the server with it.
//!
//! So the app's delegate gets the method AppKit asks before terminating,
//! `applicationShouldTerminate:`. The windowing library does not have one; it is added to its
//! delegate's class when the app starts. The answer:
//!
//! - The Dock asked, and a server is running here: "not now", and the shell is told to do what
//!   Quit does (`asked`).
//! - Anybody else asked: yes. That is the system logging out or restarting, the updater replacing
//!   the app, a script, Activity Monitor. Each of them means the whole program, and an answer of
//!   "not now" to any of them would hold up a restart or an update.
//!
//! Whoever is not recognised gets the second answer, so the worst a wrong guess does is stop the
//! server, which is what Quit did before.

use std::sync::OnceLock;
use std::sync::atomic::{AtomicBool, Ordering};

use objc2::rc::Retained;
use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
use objc2::{class, msg_send, sel};
use objc2_foundation::NSString;

/// True while quitting the app should leave something running: a server is on.
static STAYS: AtomicBool = AtomicBool::new(false);

type Told = Box<dyn Fn(Decision) + Send + Sync>;
static TOLD: OnceLock<Told> = OnceLock::new();

/// What was answered, for the log and for the shell.
pub struct Decision {
    /// Who asked, by its identifier, when the system says.
    pub by: Option<String>,
    /// True when the answer was "not now": the shell does what Quit does instead.
    pub stays: bool,
}

/// Says whether quitting the app leaves a server running.
pub fn stays(on: bool) {
    STAYS.store(on, Ordering::SeqCst);
}

/// The Dock, which also runs the app switcher.
const DOCK: &str = "com.apple.dock";

fn decide(by: Option<&str>, stays: bool) -> bool {
    stays && by == Some(DOCK)
}

/// Adds the method to the app's delegate. Call once, on the main thread, after the event loop
/// has made the delegate. `told` runs inside AppKit's question, so it must only pass the answer
/// on (an event to the loop), never act on it.
pub fn install(told: impl Fn(Decision) + Send + Sync + 'static) -> Result<(), String> {
    if TOLD.set(Box::new(told)).is_err() {
        return Err("already installed".into());
    }
    // SAFETY: on the main thread. The delegate is an object, so it has a class; the function
    // added matches the method's declared types (returns an unsigned integer, takes the sender),
    // which is what the type string says.
    unsafe {
        let app: Retained<AnyObject> = msg_send![class!(NSApplication), sharedApplication];
        let delegate: Option<Retained<AnyObject>> = msg_send![&*app, delegate];
        let delegate = delegate.ok_or("the app has no delegate yet")?;
        let class: *const AnyClass = objc2::ffi::object_getClass(Retained::as_ptr(&delegate));
        let function: unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize =
            should_terminate;
        let added = objc2::ffi::class_addMethod(
            class.cast_mut(),
            sel!(applicationShouldTerminate:),
            std::mem::transmute::<
                unsafe extern "C-unwind" fn(*mut AnyObject, Sel, *mut AnyObject) -> usize,
                Imp,
            >(function),
            c"Q@:@".as_ptr(),
        );
        if !added.as_bool() {
            return Err("the delegate already answers that question".into());
        }
        // AppKit may have noted what the delegate answers when it was set. Setting it again
        // makes it look again.
        let nobody: *const AnyObject = std::ptr::null();
        let _: () = msg_send![&*app, setDelegate: nobody];
        let _: () = msg_send![&*app, setDelegate: &*delegate];
    }
    Ok(())
}

/// `applicationShouldTerminate:`. 0 is "not now", 1 is "yes".
unsafe extern "C-unwind" fn should_terminate(
    _this: *mut AnyObject,
    _selector: Sel,
    _sender: *mut AnyObject,
) -> usize {
    let by = asker();
    let stays = decide(by.as_deref(), STAYS.load(Ordering::SeqCst));
    if let Some(told) = TOLD.get() {
        told(Decision { by, stays });
    }
    usize::from(!stays)
}

/// The identifier of the app that sent the request being handled, if it is a request (an Apple
/// event) and the sender is an app.
fn asker() -> Option<String> {
    /// `keySenderPIDAttr`, "spid": the attribute of an Apple event that holds its sender's
    /// process number.
    const SENDER_PID: u32 = u32::from_be_bytes(*b"spid");
    // SAFETY: Foundation's and AppKit's methods with their declared types; each object is
    // checked for nil before it is used.
    unsafe {
        let manager: Option<Retained<AnyObject>> =
            msg_send![class!(NSAppleEventManager), sharedAppleEventManager];
        let event: Option<Retained<AnyObject>> = msg_send![&*manager?, currentAppleEvent];
        let sender: Option<Retained<AnyObject>> =
            msg_send![&*event?, attributeDescriptorForKeyword: SENDER_PID];
        let pid: i32 = msg_send![&*sender?, int32Value];
        let running: Option<Retained<AnyObject>> = msg_send![
            class!(NSRunningApplication),
            runningApplicationWithProcessIdentifier: pid
        ];
        // A program that is not an app (a script, a command) has no identifier: its number.
        let id: Option<Retained<NSString>> = match &running {
            Some(running) => msg_send![&**running, bundleIdentifier],
            None => None,
        };
        Some(id.map_or_else(|| format!("pid {pid}"), |id| id.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_dock_leaves_the_server_running() {
        assert!(decide(Some(DOCK), true));
        // With no server there is nothing to leave running: the Dock's Quit is a quit.
        assert!(!decide(Some(DOCK), false));
        // The system, the updater, a script, somebody unknown: the whole program.
        for other in [
            Some("com.apple.loginwindow"),
            Some("org.sparkle-project.Sparkle.Updater"),
            Some("com.apple.ActivityMonitor"),
            Some("pid 4242"),
            None,
        ] {
            assert!(!decide(other, true), "{other:?}");
        }
    }
}
