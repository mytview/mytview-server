//! The app's window.
//!
//! Decision 2 in `docs/desktop-server-design.md` said "no app window: the person's own browser is
//! the interface". After a hands-on pass (2026-12-24) the owner found that a tab among his other
//! tabs does not feel like an app, and that any browser the menu bar icon did not open lands on a
//! sign-in page nobody can pass. The window was a trial behind a switch for a day and is what the
//! app is since 2026-12-25 (the owner: "let's proceed"). `shell.rs` is how the app behaves around
//! it, and the design doc, "A window of the app's own", has what was measured.
//!
//! The page is drawn by the web view the operating system already has (WebKit on a Mac, the
//! Chromium-based WebView2 on Windows), through `wry`. No browser engine is in the app.
//!
//! The way back: `MYTVIEW_WINDOW=0`, or `"look": "browser"` in settings.json. Then nothing in this
//! file runs, there is a menu bar icon only, and "Open MytView" opens the person's browser.
//!
//! What a browser tab gave for free and the window has to supply itself: the way back and forward
//! (the Go menu, and the two-finger swipe), reload and zoom (the View menu), copy and paste (they
//! only reach a web view through an Edit menu), and somewhere for a link to another site to go
//! (the person's browser, never this window).
//!
//! The window also has one page that is the app's own and comes from no server (`SETTINGS`,
//! `pages/settings.html`): the server on this computer, the other servers, and what is shown
//! while a server starts or cannot be reached. It is served to the web view under a scheme of
//! ours, reads the app's state as JSON and asks for things with `window.ipc.postMessage`.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::rc::Rc;

use crate::config::{Look, Remote};
use tao::dpi::LogicalSize;
use tao::event_loop::EventLoopWindowTarget;
use tao::window::{Theme, Window, WindowBuilder, WindowId};
use wry::http::{HeaderMap, HeaderValue, Response};
use wry::{NewWindowResponse, PageLoadEvent, WebView, WebViewBuilder};

/// The page colour of the default theme (`--color-base-100` in the server's `app.css`), so the
/// window is never white while a page loads.
const INK: (u8, u8, u8, u8) = (0x14, 0x16, 0x1a, 0xff);

/// The sizes Cmd-plus and Cmd-minus step through.
const ZOOM: [f64; 11] = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];
const ZOOM_NORMAL: usize = 5;

/// The name this window's session carries in the Devices list (`X-Client-Name`, the header the
/// apps send too).
const CLIENT_NAME: &str = "MytView Desktop";

/// The scheme the app's own page is served under.
const SCHEME: &str = "mytview";

/// The app's own page. Its path is not "/", so a test that asks "is the window on a server's
/// home page" is never answered by this one.
pub const SETTINGS: &str = "mytview://app/settings";

/// What every page in the window is told before its own scripts run: that it is inside this app,
/// and where the person picks another server. A MytView page that knows the hook
/// (`server/src/lib/host.ts`) offers "Switch server…" in its account menu and on its sign-in page,
/// as a plain link to that address; a page that does not know it ignores this.
///
/// It names the app's own page and nothing else. Which servers the person has is NOT in it: a
/// page of one server, which may be somebody else's, must not learn the address of another. And
/// it gives the page no way to ask the shell for anything: following the link is a navigation
/// like any other, to a page any page could already send the window to.
fn host_script() -> String {
    format!(
        r#"Object.defineProperty(window, "mytviewHost", {{ value: Object.freeze({{ servers: "{SETTINGS}" }}) }});"#
    )
}

/// The app's own page, told to reach the server at this place in the list and go there.
pub fn connecting(index: usize) -> String {
    format!("{SETTINGS}#connect={index}")
}

/// How MytView is shown on this run. The environment wins over the settings file, so a single run
/// can try it either way.
pub fn look(setting: Look) -> Look {
    match std::env::var("MYTVIEW_WINDOW").ok().as_deref() {
        // "dock" was a second look of the first trial.
        Some("1") | Some("true") | Some("dock") => Look::App,
        Some("0") | Some("false") => Look::Browser,
        _ => setting,
    }
}

/// What the page asks of the shell. The web view's callbacks run in the middle of the event loop,
/// where they cannot reach the window, so each one sends one of these instead.
pub enum Ask {
    /// The page's title changed.
    Title(String),
    /// A link to somewhere that is not a server of ours: it belongs in the person's browser.
    External(String),
    /// A link of ours that asked for a new window: there is one window, so it loads here.
    Load(String),
    /// The app's own page asks for something: a JSON message (`shell.rs`, `on_page`).
    Do(String),
    /// A page finished loading, at this address.
    Loaded(String),
    /// A file the page offered was saved here (a backup from the server's Backup page). A browser
    /// shows a download in its own bar; this window has none, so the shell shows the file.
    Saved(PathBuf),
    /// The page said something to a test (`window.ipc.postMessage`).
    #[cfg(feature = "probe")]
    Said(String),
}

/// How a window is opened.
pub struct Opening<'a> {
    /// Where it starts: a single-use sign-in link, the app's own page, or a server's address.
    pub url: &'a str,
    /// Keep nothing between runs (cookies, caches). Used when the data folder is not the real one,
    /// so a test or a second copy never touches the cookies of the installed app.
    pub private: bool,
    /// Where a file a page offers is saved. None is the person's Downloads folder, as in a
    /// browser.
    pub downloads: Option<PathBuf>,
    /// Do not come to the front or take the keyboard. Tests use it: the person at the Mac is
    /// typing somewhere else.
    pub quiet: bool,
}

pub struct MainWindow {
    // The web view goes first: fields are dropped in this order, and it must go before its window.
    webview: WebView,
    window: Window,
    zoom: usize,
}

impl MainWindow {
    /// `ours` answers "does this address belong in the window" each time a link is clicked,
    /// because the servers, and the port of the one on this computer, change while it is open.
    /// `page` answers a request for the app's own page: a path, for a type and a body.
    pub fn open<T: 'static>(
        target: &EventLoopWindowTarget<T>,
        opening: Opening<'_>,
        ours: impl Fn(&str) -> bool + Clone + 'static,
        page: impl Fn(&str) -> Option<(&'static str, Vec<u8>)> + Send + Sync + 'static,
        ask: impl Fn(Ask) + Clone + 'static,
    ) -> Result<MainWindow, String> {
        let window = WindowBuilder::new()
            .with_title("MytView")
            .with_inner_size(LogicalSize::new(1280.0, 820.0))
            .with_min_inner_size(LogicalSize::new(420.0, 320.0))
            .with_theme(Some(Theme::Dark))
            .with_background_color(INK)
            .with_focused(!opening.quiet)
            .build(target)
            .map_err(|e| format!("could not make the window: {e}"))?;

        let saving: Rc<RefCell<HashMap<String, PathBuf>>> = Rc::default();
        let builder = WebViewBuilder::new()
            .with_url_and_headers(opening.url, sign_in_headers())
            .with_background_color(INK)
            .with_incognito(opening.private)
            .with_focused(!opening.quiet)
            // In the main frame only: a frame inside a page is not told.
            .with_initialization_script(host_script())
            // "Play next" and resuming start a video without a click, as they do in a browser the
            // person has used the site in.
            .with_autoplay(true)
            .with_back_forward_navigation_gestures(true)
            .with_document_title_changed_handler({
                let ask = ask.clone();
                move |title| ask(Ask::Title(title))
            })
            // A link inside a server of ours is followed here. Anything else is not ours to show:
            // it opens in the person's browser and this window stays where it was.
            .with_navigation_handler({
                let (ask, ours) = (ask.clone(), ours.clone());
                move |url| {
                    if stays(&url, &ours) {
                        return true;
                    }
                    ask(Ask::External(url));
                    false
                }
            })
            .with_new_window_req_handler({
                let (ask, ours) = (ask.clone(), ours.clone());
                move |url, _features| {
                    if stays(&url, &ours) {
                        ask(Ask::Load(url));
                    } else {
                        ask(Ask::External(url));
                    }
                    NewWindowResponse::Deny
                }
            })
            .with_on_page_load_handler({
                let ask = ask.clone();
                move |event, url| {
                    if matches!(event, PageLoadEvent::Finished) {
                        ask(Ask::Loaded(url));
                    }
                }
            })
            // A download goes to the person's Downloads folder, as in a browser. The web view
            // reports where a download WILL go when it starts and only its address when it ends,
            // so the place is remembered in between.
            .with_download_started_handler({
                let saving = Rc::clone(&saving);
                let downloads = opening.downloads.clone();
                move |url, path| {
                    if let (Some(folder), Some(name)) = (&downloads, path.file_name()) {
                        *path = free_name(folder, &name.to_string_lossy());
                    }
                    if let Some(folder) = path.parent() {
                        let _ = std::fs::create_dir_all(folder);
                    }
                    saving.borrow_mut().insert(url, path.clone());
                    true
                }
            })
            .with_download_completed_handler({
                let ask = ask.clone();
                move |url, _path, ok| {
                    if let (Some(path), true) = (saving.borrow_mut().remove(&url), ok) {
                        ask(Ask::Saved(path));
                    }
                }
            })
            .with_custom_protocol(SCHEME.into(), move |_id, request| {
                let found = page(request.uri().path());
                let (status, kind, body) = match found {
                    Some((kind, body)) => (200, kind, body),
                    None => (404, "text/plain", b"not here".to_vec()),
                };
                Response::builder()
                    .status(status)
                    .header("Content-Type", kind)
                    .header("Cache-Control", "no-store")
                    .body(Cow::Owned(body))
                    .unwrap_or_default()
            })
            // Only the app's own page may ask the shell for anything. A page of a server, which
            // may be somebody else's, is never listened to (a test listens to it, to hear what a
            // script it ran found).
            .with_ipc_handler({
                let ask = ask.clone();
                move |message| {
                    let ours = message.uri().scheme_str() == Some(SCHEME);
                    let body = message.into_body();
                    match ours {
                        true => ask(Ask::Do(body)),
                        #[cfg(feature = "probe")]
                        false => ask(Ask::Said(body)),
                        #[cfg(not(feature = "probe"))]
                        false => {}
                    }
                }
            })
            // Safari's Web Inspector can attach to a development build's window, never to a release.
            .with_devtools(cfg!(debug_assertions));

        let webview = builder
            .build(&window)
            .map_err(|e| format!("could not make the web view: {e}"))?;
        Ok(MainWindow {
            webview,
            window,
            zoom: ZOOM_NORMAL,
        })
    }

    pub fn id(&self) -> WindowId {
        self.window.id()
    }

    /// Brings the window, and with it the app, to the front.
    pub fn focus(&self) {
        self.window.set_minimized(false);
        self.window.set_focus();
        let _ = self.webview.focus();
    }

    pub fn set_title(&self, title: &str) {
        let title = title.trim();
        self.window
            .set_title(if title.is_empty() { "MytView" } else { title });
    }

    /// Opens a fresh sign-in link: after the server was started again its old address and the old
    /// session may both be gone.
    pub fn sign_in(&self, url: &str) -> Result<(), String> {
        self.webview
            .load_url_with_headers(url, sign_in_headers())
            .map_err(|e| e.to_string())
    }

    pub fn load(&self, url: &str) -> Result<(), String> {
        self.webview.load_url(url).map_err(|e| e.to_string())
    }

    /// The address the window is at now.
    pub fn url(&self) -> Option<String> {
        self.webview.url().ok()
    }

    /// One of the window's own menu items. Returns false for an id that is not the window's.
    pub fn command(&mut self, id: &str) -> bool {
        let done = match id {
            "win.back" => self.webview.go_back(),
            "win.forward" => self.webview.go_forward(),
            "win.reload" => self.webview.reload(),
            "win.zoom_in" => self.set_zoom(self.zoom + 1),
            "win.zoom_out" => self.set_zoom(self.zoom.saturating_sub(1)),
            "win.zoom_reset" => self.set_zoom(ZOOM_NORMAL),
            _ => return false,
        };
        // Nothing to do about a web view that will not go back: the menu item simply did nothing.
        let _ = done;
        true
    }

    fn set_zoom(&mut self, step: usize) -> wry::Result<()> {
        self.zoom = step.min(ZOOM.len() - 1);
        self.webview.zoom(ZOOM[self.zoom])
    }

    /// Runs a script in the page and hands its result, as JSON, to `done`.
    pub fn eval(&self, script: &str, done: impl Fn(String) + Send + 'static) -> Result<(), String> {
        self.webview
            .evaluate_script_with_callback(script, done)
            .map_err(|e| e.to_string())
    }

    /// The system's number for this window, which `screencapture -l` takes.
    #[cfg(all(feature = "probe", target_os = "macos"))]
    pub fn number(&self) -> isize {
        use wry::WebViewExtMacOS;
        self.webview.ns_window().windowNumber()
    }
}

/// A name in `folder` that no file has yet: the name itself, else "name (1).ext", "name (2).ext",
/// the way a browser numbers a second download of the same file.
fn free_name(folder: &Path, name: &str) -> PathBuf {
    let (stem, ext) = match name.split_once('.') {
        Some((stem, ext)) => (stem, format!(".{ext}")),
        None => (name, String::new()),
    };
    let mut path = folder.join(name);
    let mut n = 1;
    while path.exists() {
        path = folder.join(format!("{stem} ({n}){ext}"));
        n += 1;
    }
    path
}

fn sign_in_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert("X-Client-Name", HeaderValue::from_static(CLIENT_NAME));
    headers
}

/// Where an address belongs: in this window when it is the app's own page, a server of ours, or
/// not a place at all (like the blank page a frame starts on); in the person's browser otherwise.
fn stays(url: &str, ours: &impl Fn(&str) -> bool) -> bool {
    url.starts_with("about:")
        || url.starts_with("blob:")
        || url.starts_with("data:")
        || crate::config::within(url, "mytview://app")
        || ours(url)
}

/// The addresses that belong in the window: the server on this computer, under both of its
/// names, and the servers the person added.
pub fn is_ours(url: &str, port: Option<u16>, servers: &[Remote]) -> bool {
    use crate::config::within;
    let local = port.is_some_and(|port| {
        ["127.0.0.1", "localhost"]
            .iter()
            .any(|host| within(url, &format!("http://{host}:{port}")))
    });
    local || servers.iter().any(|server| within(url, &server.url))
}

/// The menu bar of the app, and the one menu in it that changes while the app runs.
#[cfg(target_os = "macos")]
pub struct AppMenu {
    pub menu: tray_icon::menu::Menu,
    servers: tray_icon::menu::Submenu,
}

#[cfg(target_os = "macos")]
impl AppMenu {
    /// The menu bar a Mac app with a window is expected to have. Its items arrive in the event
    /// loop like the menu bar icon's; the ids starting with `win.` are for
    /// [`MainWindow::command`], the others for the shell.
    pub fn new(updates: bool) -> AppMenu {
        use tray_icon::menu::accelerator::{Accelerator, Code, Modifiers};
        use tray_icon::menu::{IsMenuItem, Menu, MenuItem, PredefinedMenuItem as Std, Submenu};

        let key = |code| Some(Accelerator::new(Modifiers::META, code));
        let item = |id: &str, text: &str, code| MenuItem::with_id(id, text, true, key(code));

        // The first menu is the one that carries the app's name, whatever it is called here.
        let (about, services, hide, hide_others, show_all) = (
            Std::about(None, None),
            Std::services(None),
            Std::hide(None),
            Std::hide_others(None),
            Std::show_all(None),
        );
        let line = [(); 4].map(|_| Std::separator());
        // Not the stock Quit: ours goes through the event loop, which decides what Quit means
        // (`shell.rs`: the app leaves, the server stays).
        let quit = item("app.quit", "Quit MytView Desktop", Code::KeyQ);
        // Where a Mac app keeps them: right under About. Only an app that carries the updater
        // offers to look for updates.
        let check = MenuItem::with_id("app.updates", "Check for Updates…", true, None);
        let settings = item("app.settings", "Settings…", Code::Comma);
        let mut items: Vec<&dyn IsMenuItem> = vec![&about];
        if updates {
            items.push(&check);
        }
        items.extend([
            &line[0] as &dyn IsMenuItem,
            &settings,
            &line[1],
            &services,
            &line[2],
            &hide,
            &hide_others,
            &show_all,
            &line[3],
            &quit,
        ]);
        let app = Submenu::with_items("MytView Desktop", true, &items);

        let file = Submenu::with_items(
            "File",
            true,
            &[
                &MenuItem::with_id("win.browser", "Open in Browser", true, None),
                &Std::separator(),
                &Std::close_window(None),
            ],
        );
        // Without these a web view gets no Cmd-C, Cmd-V or Cmd-A at all.
        let edit = Submenu::with_items(
            "Edit",
            true,
            &[
                &Std::undo(None),
                &Std::redo(None),
                &Std::separator(),
                &Std::cut(None),
                &Std::copy(None),
                &Std::paste(None),
                &Std::select_all(None),
            ],
        );
        let view = Submenu::with_items(
            "View",
            true,
            &[
                &item("win.reload", "Reload", Code::KeyR),
                &Std::separator(),
                &item("win.zoom_reset", "Actual Size", Code::Digit0),
                &item("win.zoom_in", "Zoom In", Code::Equal),
                &item("win.zoom_out", "Zoom Out", Code::Minus),
                &Std::separator(),
                &Std::fullscreen(None),
            ],
        );
        let go = Submenu::with_items(
            "Go",
            true,
            &[
                &item("win.back", "Back", Code::BracketLeft),
                &item("win.forward", "Forward", Code::BracketRight),
            ],
        );
        // Filled by `set_servers`.
        let servers = Ok(Submenu::new("Servers", true));
        let window = Submenu::with_items(
            "Window",
            true,
            &[
                &Std::minimize(None),
                &Std::maximize(None),
                &Std::separator(),
                &Std::bring_all_to_front(None),
            ],
        );

        let menu = Menu::new();
        let submenus = [app, file, edit, view, go, servers, window];
        for submenu in submenus.iter().flatten() {
            let _ = menu.append(submenu);
        }
        if let Some(Ok(window)) = submenus.last() {
            window.set_as_windows_menu_for_nsapp();
        }
        let servers = match &submenus[5] {
            Ok(servers) => servers.clone(),
            Err(_) => Submenu::new("Servers", true),
        };
        AppMenu { menu, servers }
    }

    /// Fills the Servers menu: the one on this computer when there is one, the others, and the
    /// way to add one. `shown` is the place of the one the window is showing: `Some(None)` for
    /// this computer, `Some(Some(index))` for another, `None` for neither.
    pub fn set_servers(&self, local: bool, remotes: &[Remote], shown: Option<Option<usize>>) {
        use tray_icon::menu::{CheckMenuItem, MenuItem, PredefinedMenuItem};

        while self.servers.remove_at(0).is_some() {}
        if local {
            let here = shown == Some(None);
            let _ = self.servers.append(&CheckMenuItem::with_id(
                "srv.local",
                "This Mac",
                true,
                here,
                None,
            ));
        }
        for (index, server) in remotes.iter().enumerate() {
            let here = shown == Some(Some(index));
            let _ = self.servers.append(&CheckMenuItem::with_id(
                format!("srv.{index}"),
                &server.name,
                true,
                here,
                None,
            ));
        }
        if local || !remotes.is_empty() {
            let _ = self.servers.append(&PredefinedMenuItem::separator());
        }
        let _ = self
            .servers
            .append(&MenuItem::with_id("srv.add", "Add Server…", true, None));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_second_download_of_the_same_file_gets_a_number() {
        let folder = std::env::temp_dir().join(format!("mytview-free-name-{}", std::process::id()));
        std::fs::create_dir_all(&folder).unwrap();
        let first = free_name(&folder, "mytview-backup-2026-12-25.db");
        assert_eq!(first, folder.join("mytview-backup-2026-12-25.db"));
        std::fs::write(&first, b"x").unwrap();
        let second = free_name(&folder, "mytview-backup-2026-12-25.db");
        assert_eq!(second, folder.join("mytview-backup-2026-12-25 (1).db"));
        std::fs::write(&second, b"x").unwrap();
        assert_eq!(
            free_name(&folder, "mytview-backup-2026-12-25.db"),
            folder.join("mytview-backup-2026-12-25 (2).db")
        );
        assert_eq!(free_name(&folder, "plain"), folder.join("plain"));
        std::fs::remove_dir_all(&folder).unwrap();
    }

    #[test]
    fn links_inside_a_server_of_ours_stay_and_the_rest_leave() {
        let remotes = [Remote {
            name: "Living room".into(),
            url: "http://192.168.1.20:8700".into(),
        }];
        let ours = |url: &str| is_ours(url, Some(8700), &remotes);
        for here in [
            "http://127.0.0.1:8700",
            "http://127.0.0.1:8700/",
            "http://127.0.0.1:8700/video/abc?t=12",
            "http://127.0.0.1:8700?next=/",
            "http://localhost:8700/admin/libraries#order",
            "http://192.168.1.20:8700/login?next=/",
            "about:blank",
            "blob:http://127.0.0.1:8700/6f1d",
            "mytview://app/settings",
            "mytview://app/settings#connect=0",
        ] {
            assert!(stays(here, &ours), "{here}");
        }
        for away in [
            "https://www.patreon.com/someone",
            "http://127.0.0.1:87001/",
            "http://127.0.0.1:8701/",
            "http://127.0.0.1:8700.example.com/",
            "http://192.168.1.21:8700/",
            "https://192.168.1.20:8700/",
            "https://127.0.0.1:8700/",
            "mailto:someone@example.com",
            "mytview://application/settings",
        ] {
            assert!(!stays(away, &ours), "{away}");
        }
        // No server on this computer and none added, so only the app's own page stays.
        let nothing = |url: &str| is_ours(url, None, &[]);
        assert!(!stays("http://127.0.0.1:8700/", &nothing));
        assert!(stays(SETTINGS, &nothing));
    }

    #[test]
    fn the_environment_wins_over_the_setting() {
        // One test, because the environment is shared by every test in the process.
        // SAFETY: no other test in this crate reads or writes MYTVIEW_WINDOW.
        unsafe { std::env::remove_var("MYTVIEW_WINDOW") };
        assert_eq!(look(Look::Browser), Look::Browser);
        assert_eq!(look(Look::App), Look::App);
        unsafe { std::env::set_var("MYTVIEW_WINDOW", "1") };
        assert_eq!(look(Look::Browser), Look::App);
        unsafe { std::env::set_var("MYTVIEW_WINDOW", "dock") };
        assert_eq!(look(Look::Browser), Look::App);
        unsafe { std::env::set_var("MYTVIEW_WINDOW", "0") };
        assert_eq!(look(Look::App), Look::Browser);
        unsafe { std::env::remove_var("MYTVIEW_WINDOW") };
    }
}
