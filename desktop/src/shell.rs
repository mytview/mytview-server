//! The event loop: the menu bar icon, the app's window, and what each of them stands for.
//!
//! Two looks (`config::Look`), fixed for the run.
//!
//! **App**, what the app is (the owner's model of 2026-12-25, in
//! `docs/desktop-server-design.md`, "The app and the server"). Two things, two icons:
//!
//! - The Dock icon is the APP: a window that shows a MytView server. By default the one on this
//!   computer; it can also show others (a list in the settings), with or without one of its own.
//! - The menu bar icon is the SERVER on this computer. It is there exactly while that server is
//!   meant to run, and its menu is the server's.
//!
//! What follows from it, and what this file keeps true:
//!
//! - Quitting the app (Cmd-Q, the menu, the Dock) closes the window and takes the Dock icon away.
//!   The server and its icon stay. With no server here, quitting ends the program.
//! - "Stop Server" in the icon's menu stops the server and takes the icon away, and it stays off
//!   until it is started again (the app's Settings page). With no window open, that ends the
//!   program: there is nothing left of it to see.
//! - Something else asking the program to end (the system logging out, the updater, a script)
//!   ends all of it: `quit.rs`.
//! - Everything the icon's menu does can also be done from the app (its Settings page), because a
//!   menu bar icon that does not fit beside a notch is hidden without a sign.
//! - The server is for this computer only until the person shares it on their network, on the
//!   app's Settings page (`share`, design decision 6). That is also when its owner stops being an
//!   account the app made and becomes the person's own (`account.rs`).
//!
//! **Browser**, the way back (`MYTVIEW_WINDOW=0`, or `"look": "browser"` in settings.json): what
//! the app was before it had a window. A menu bar icon and nothing else: "Open MytView" opens the
//! person's browser signed in, "Quit" stops the server and ends the program. Sharing on the
//! network is not offered there.
//!
//! One rule for the whole file: **nothing that waits for the person runs inside the event
//! handler** (`ask_folder` says why). A message goes on the app's own page or in the icon's menu,
//! never in a dialog opened from here.

use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::{Duration, Instant};

use tao::event::{Event, StartCause, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tray_icon::menu::{Menu, MenuEvent, MenuId, MenuItem, PredefinedMenuItem};
use tray_icon::{Icon, TrayIcon, TrayIconBuilder};

use crate::config::{self, Look, Remote};
use crate::window::{self, MainWindow, SETTINGS};
use crate::{App, Local, STOP, Shown, folder_label, lock, open_in_browser};

/// How many times in one run a server that stops by itself is started again.
const MAX_RESTARTS: u32 = 3;

enum UserEvent {
    Menu(MenuId),
    /// `boot` finished. The flag asks for the browser to open, as after the very first start.
    Booted(Result<u16, String>, bool),
    OpenFailed(String),
    /// A sign-in link for the server on this computer is ready, for the app's window.
    SignIn(String),
    /// The page in the window asks for something.
    Window(window::Ask),
    /// The folder dialog was answered, with a folder or without. The flag says it was the
    /// question a first start begins with (the Browser look).
    Folder(Option<PathBuf>, bool),
    /// The Dock asked the app to quit and was told "not now" (`quit.rs`): do what Quit does.
    Quit,
    /// What the first page of a server that was just added calls itself (its address, the title).
    Titled(String, String),
    /// "Share on My Network", step 1, came back: the owner has the name and password the person
    /// chose, or the server said why not.
    Shared(Result<(), String>),
}

type Target = EventLoopWindowTarget<UserEvent>;

pub fn run(app: Arc<App>) -> ! {
    // A test always gets the window, and nothing of it comes to the front.
    #[cfg(feature = "probe")]
    let probe = crate::probe::Probe::from_env();
    #[cfg(feature = "probe")]
    let probing = probe.is_some();
    #[cfg(not(feature = "probe"))]
    let probing = false;
    let look = match window::look(lock(&app.settings).look) {
        Look::Browser if probing => Look::App,
        look => look,
    };

    let mut event_loop = EventLoopBuilder::<UserEvent>::with_user_event().build();
    #[cfg(target_os = "macos")]
    {
        use tao::platform::macos::{ActivationPolicy, EventLoopExtMacOS};
        // The app with a window opens it as it starts, so it is an app in the Dock from the
        // start, which is also what its Info.plist says; the other is a menu bar icon and
        // nothing else, and leaves the Dock here.
        event_loop.set_activation_policy(match look {
            Look::App => ActivationPolicy::Regular,
            Look::Browser => ActivationPolicy::Accessory,
        });
        if probing {
            event_loop.set_activate_ignoring_other_apps(false);
        }
    }

    let proxy = event_loop.create_proxy();
    {
        let proxy = proxy.clone();
        MenuEvent::set_event_handler(Some(Arc::new(move |event: MenuEvent| {
            let _ = proxy.send_event(UserEvent::Menu(event.id));
        })));
    }

    // Only an app that carries the updater offers to look for updates (`updates.rs`).
    #[cfg(target_os = "macos")]
    let updates = crate::updates::carried();
    #[cfg(not(target_os = "macos"))]
    let updates = false;

    let mut shell = Shell {
        items: Items::new(&app, look, updates),
        app,
        proxy,
        look,
        probing,
        updates,
        tray: None,
        icon: false,
        window: None,
        unproven: None,
        asking: false,
        stay: false,
        restarts: 0,
        last_check: Instant::now(),
        #[cfg(target_os = "macos")]
        app_menu: None,
        #[cfg(target_os = "macos")]
        updater: None,
        #[cfg(feature = "probe")]
        probe,
    };
    event_loop.run(move |event, target, flow| shell.on_event(event, target, flow))
}

/// The menu of the menu bar icon, and the lines of it that change.
struct Items {
    menu: Menu,
    open: MenuItem,
    status: MenuItem,
    folder: MenuItem,
}

impl Items {
    fn new(app: &App, look: Look, updates: bool) -> Items {
        let open = MenuItem::with_id("tray.open", "Open MytView", false, None);
        let status = MenuItem::with_id("tray.status", "Starting…", false, None);
        let folder = MenuItem::with_id(
            "tray.folder",
            folder_label(lock(&app.settings).media_root.as_deref()),
            false,
            None,
        );
        let change = MenuItem::with_id("tray.change", "Change Media Folder…", true, None);
        let check = MenuItem::with_id("app.updates", "Check for Updates…", true, None);
        let line = || PredefinedMenuItem::separator();
        let menu = Menu::new();
        match look {
            Look::Browser => {
                let quit = MenuItem::with_id("tray.quit", "Quit MytView Desktop", true, None);
                let _ = menu.append_items(&[&open, &status, &line(), &folder, &change, &line()]);
                if updates {
                    let _ = menu.append(&check);
                }
                let _ = menu.append(&quit);
            }
            // The icon is the server, so its menu is the server's: what it is doing, the ways
            // in, what it serves, and the way to stop it.
            Look::App => {
                let browser = MenuItem::with_id("tray.browser", "Open in Browser", true, None);
                let libraries = MenuItem::with_id("tray.libraries", "Libraries…", true, None);
                // The server's Backup page: download a backup, or put one back.
                let backup = MenuItem::with_id("tray.backup", "Backup…", true, None);
                // The app's own page: this server's state and folder, and the other servers.
                // Somebody looking for "another server" looks here first.
                let settings = MenuItem::with_id("tray.settings", "Settings…", true, None);
                // On the app's own page: who else can reach this server, and how they connect.
                let share = MenuItem::with_id("tray.share", "Share on My Network…", true, None);
                let stop = MenuItem::with_id("tray.stop", "Stop Server", true, None);
                let _ = menu.append_items(&[
                    &status,
                    &open,
                    &browser,
                    &line(),
                    &folder,
                    &change,
                    &libraries,
                    &backup,
                    &share,
                    &settings,
                    &line(),
                ]);
                if updates {
                    let _ = menu.append_items(&[&check, &line()]);
                }
                let _ = menu.append(&stop);
            }
        }
        Items {
            menu,
            open,
            status,
            folder,
        }
    }
}

struct Shell {
    app: Arc<App>,
    proxy: EventLoopProxy<UserEvent>,
    look: Look,
    /// A test is driving the app: nothing comes to the front, no icon is put in the menu bar
    /// and nothing is opened in the person's browser.
    probing: bool,
    updates: bool,
    items: Items,
    tray: Option<TrayIcon>,
    /// True while the menu bar icon is meant to be there (a test has none on screen): in the App
    /// look, exactly while the server on this computer is meant to run.
    icon: bool,
    window: Option<MainWindow>,
    /// The address of a server that was just added and has not yet shown that it is a MytView
    /// server.
    unproven: Option<String>,
    /// True while the folder dialog is open, so that it is not asked for twice.
    asking: bool,
    /// The server is being started again for something asked on the app's own page (sharing on
    /// or off), and the person is reading that page: the window does not follow the server.
    stay: bool,
    restarts: u32,
    last_check: Instant,
    /// The app's menu bar, in the App look.
    #[cfg(target_os = "macos")]
    app_menu: Option<window::AppMenu>,
    #[cfg(target_os = "macos")]
    updater: Option<crate::updates::Updater>,
    #[cfg(feature = "probe")]
    probe: Option<crate::probe::Probe>,
}

impl Shell {
    fn on_event(&mut self, event: Event<UserEvent>, target: &Target, flow: &mut ControlFlow) {
        *flow = ControlFlow::WaitUntil(Instant::now() + Duration::from_millis(500));
        match event {
            // On macOS the icon has to be created on the main thread once the loop is running.
            Event::NewEvents(StartCause::Init) => self.started(target),
            Event::UserEvent(event) => self.on_user(event, target, flow),
            Event::WindowEvent {
                window_id,
                event: WindowEvent::CloseRequested,
                ..
            } if self.window.as_ref().is_some_and(|w| w.id() == window_id) => {
                self.close_window(target, flow);
            }
            // Opening the app again while it runs (a second double-click, or a click on its Dock
            // icon) means "show me MytView".
            Event::Reopen { .. } => self.reopened(target),
            Event::MainEventsCleared => self.tick(target, flow),
            Event::LoopDestroyed => {
                self.app.shutdown();
                drop(self.window.take());
                drop(self.tray.take()); // removes the icon from the menu bar
            }
            _ => {}
        }
    }

    fn started(&mut self, target: &Target) {
        #[cfg(target_os = "macos")]
        {
            let (app, proxy) = (Arc::clone(&self.app), self.proxy.clone());
            let installed = crate::quit::install(move |decision| {
                let by = decision.by.as_deref().unwrap_or("somebody unnamed");
                if decision.stays {
                    app.log(&format!(
                        "asked to quit by {by}: the app leaves, the server stays"
                    ));
                    let _ = proxy.send_event(UserEvent::Quit);
                } else {
                    app.log(&format!("asked to quit by {by}"));
                }
            });
            if let Err(reason) = installed {
                self.app.log(&format!(
                    "the Dock's Quit will end the server too: {reason}"
                ));
            }
            match crate::updates::Updater::start() {
                Ok(Some(started)) => {
                    self.app.log("updates: Sparkle started");
                    self.updater = Some(started);
                }
                Ok(None) => {}
                Err(reason) => self.app.log(&format!("updates: {reason}")),
            }
        }

        match self.look {
            Look::Browser => {
                self.show_icon(true);
                if lock(&self.app.settings).media_root.is_none() {
                    self.items.status.set_text("Choose a media folder to start");
                    self.asking = true;
                    ask_folder(&self.proxy, None, true);
                    return;
                }
                // The menu bar app waits to be asked, except the very first time.
                let first_run = lock(&self.app.settings).first_start();
                self.boot(first_run);
            }
            Look::App => {
                #[cfg(target_os = "macos")]
                {
                    let menu = window::AppMenu::new(self.updates);
                    menu.menu.init_for_nsapp();
                    self.app_menu = Some(menu);
                }
                let (serves, last, first) = {
                    let settings = lock(&self.app.settings);
                    (
                        settings.serves(),
                        settings.last.clone(),
                        settings.servers.first().map(|s| s.url.clone()),
                    )
                };
                if serves {
                    self.show_icon(true);
                    self.boot(false);
                }
                // Where the window was last, when that is still somewhere; else the server here,
                // else the first of the others, else the page where one is chosen.
                let known = |url: &str| {
                    lock(&self.app.settings)
                        .servers
                        .iter()
                        .any(|s| s.url == url)
                };
                let shown = match last.as_deref() {
                    Some("local") if serves => Shown::Local,
                    Some(url) if known(url) => Shown::Remote(url.to_owned()),
                    _ if serves => Shown::Local,
                    _ => first.map_or(Shown::Settings, Shown::Remote),
                };
                self.set_shown(shown);
                self.go(target);
            }
        }
    }

    // --- the server on this computer ------------------------------------------------------------

    fn set_local(&mut self, local: Local) {
        let shared = lock(&self.app.settings).share;
        self.items.status.set_text(match &local {
            Local::Off => "Off".to_owned(),
            Local::Starting => "Starting…".to_owned(),
            Local::Running if shared => "Running, shared on your network".to_owned(),
            Local::Running => "Running on this Mac only".to_owned(),
            Local::Failed(reason) => format!("Not running: {reason}"),
        });
        self.items.open.set_enabled(local == Local::Running);
        lock(&self.app.ui).local = local;
    }

    /// Starts the server off the main thread; `Booted` says how it went.
    fn boot(&mut self, open_browser: bool) {
        self.set_local(Local::Starting);
        let (app, proxy) = (Arc::clone(&self.app), self.proxy.clone());
        std::thread::spawn(move || {
            let result = app.boot();
            let _ = proxy.send_event(UserEvent::Booted(result, open_browser));
        });
    }

    /// Puts the icon in the menu bar or takes it away. In the App look the icon IS the server
    /// being on, so this also says what quitting the app leaves behind.
    fn show_icon(&mut self, on: bool) {
        self.icon = on;
        #[cfg(target_os = "macos")]
        crate::quit::stays(on && self.look == Look::App);
        if self.probing {
            return;
        }
        if !on {
            self.tray = None;
        } else if self.tray.is_none() {
            self.tray = build_tray(&self.app, &self.items.menu);
        }
    }

    /// The person turns the server on (the app's own page).
    fn start_server(&mut self) {
        if self.app.booting.load(Ordering::SeqCst) || self.app.port().is_some() {
            return;
        }
        if lock(&self.app.settings).media_root.is_none() {
            self.choose_folder();
            return;
        }
        {
            let mut settings = lock(&self.app.settings);
            settings.server = true;
            self.app.save_settings(&settings);
        }
        self.restarts = 0;
        self.show_icon(true);
        self.set_shown(Shown::Local);
        self.boot(false);
    }

    /// "Stop Server": the server stops, its icon goes, and it stays off until it is started
    /// again. With no window open nothing of the program is left to see, so it ends.
    fn stop_server(&mut self, flow: &mut ControlFlow) {
        {
            let mut settings = lock(&self.app.settings);
            settings.server = false;
            self.app.save_settings(&settings);
        }
        self.app.shutdown();
        self.app
            .log("the server was stopped by the person and stays off");
        self.set_local(Local::Off);
        self.show_icon(false);
        let was_here = self.shown() == Shown::Local;
        if was_here {
            self.set_shown(Shown::Settings);
        }
        match &self.window {
            None => *flow = ControlFlow::Exit,
            // The page it was showing is gone with the server.
            Some(window) if was_here && on_this_computer(window) => {
                let _ = window.load(SETTINGS);
            }
            Some(_) => {}
        }
    }

    // --- sharing on the network -----------------------------------------------------------------

    /// "Share on My Network" (design decision 6), asked for on the app's own page. An owner that
    /// still has the app's password first gets the name and the password the person chose: a
    /// question to the server, so off this thread, and `Shared` brings the answer. Then the
    /// server is started again, listening on the network.
    fn share(&mut self, name: &str, password: &str) {
        let (own, shared) = {
            let settings = lock(&self.app.settings);
            (settings.own_password, settings.share)
        };
        {
            let mut ui = lock(&self.app.ui);
            if shared || ui.busy || ui.local != Local::Running {
                return;
            }
            ui.notice = None;
            ui.busy = !own;
        }
        if own {
            return self.set_sharing(true);
        }
        let (app, proxy) = (Arc::clone(&self.app), self.proxy.clone());
        let (name, password) = (name.to_owned(), password.to_owned());
        std::thread::spawn(move || {
            let _ = proxy.send_event(UserEvent::Shared(app.make_own(&name, &password)));
        });
    }

    fn shared(&mut self, result: Result<(), String>) {
        lock(&self.app.ui).busy = false;
        match result {
            Ok(()) => {
                self.app
                    .log("the owner has a name and a password of their own");
                self.set_sharing(true);
            }
            // The rules for a name and a password are the server's, and so are the words.
            Err(reason) => self.notice(reason),
        }
    }

    /// Turns sharing on or off. Which addresses a server listens on is decided when it starts,
    /// so a running one is started again. The window is on the app's own page (that is where
    /// this is asked for) and stays there: turned on, the page now says how to connect.
    fn set_sharing(&mut self, on: bool) {
        {
            let mut settings = lock(&self.app.settings);
            if settings.share == on {
                return;
            }
            settings.share = on;
            self.app.save_settings(&settings);
        }
        self.app.log(if on {
            "sharing on the network was turned on"
        } else {
            "sharing on the network was turned off"
        });
        // One that is not running takes it up when it next starts.
        if lock(&self.app.ui).local != Local::Running {
            return;
        }
        self.app.shutdown();
        self.restarts = 0;
        self.stay = true;
        self.boot(false);
    }

    fn choose_folder(&mut self) {
        if self.asking {
            return;
        }
        self.asking = true;
        let current = lock(&self.app.settings).media_root.clone();
        let first = current.is_none();
        ask_folder(&self.proxy, current, first);
    }

    fn folder_chosen(&mut self, chosen: Option<PathBuf>, first: bool) {
        self.asking = false;
        let Some(chosen) = chosen else {
            return;
        };
        if !first || self.look == Look::App {
            self.app.shutdown();
        }
        {
            let mut settings = lock(&self.app.settings);
            settings.media_root = Some(chosen);
            settings.server = true;
            self.app.save_settings(&settings);
            self.items
                .folder
                .set_text(folder_label(settings.media_root.as_deref()));
        }
        self.restarts = 0;
        match self.look {
            Look::Browser => {
                let first_run = lock(&self.app.settings).first_start();
                self.boot(first && first_run);
            }
            Look::App => {
                self.show_icon(true);
                // A window that is on another server stays there.
                let follows = self
                    .window
                    .as_ref()
                    .is_none_or(|w| on_settings(w) || self.shown() == Shown::Local);
                if follows {
                    self.set_shown(Shown::Local);
                } else {
                    self.refresh_menu();
                }
                self.boot(false);
                // A page of the server that was just stopped would stay as it is, dead. The
                // app's own page says "Starting…" and the window follows when it is ready.
                if let Some(window) = self
                    .window
                    .as_ref()
                    .filter(|w| follows && on_this_computer(w))
                {
                    let _ = window.load(SETTINGS);
                }
            }
        }
    }

    fn booted(&mut self, result: Result<u16, String>, open_browser: bool) {
        let stay = std::mem::take(&mut self.stay);
        match result {
            Ok(_port) => {
                self.set_local(Local::Running);
                match self.look {
                    Look::Browser if open_browser => self.browse_signed("/"),
                    Look::Browser => {}
                    // A window that was waiting for this server, or was on it before it was
                    // started again (its address and its session may both have changed).
                    Look::App => {
                        let waits = self
                            .window
                            .as_ref()
                            .is_some_and(|w| on_settings(w) || on_this_computer(w));
                        if waits && !stay && self.shown() == Shown::Local {
                            self.sign_in("/");
                        }
                    }
                }
            }
            Err(reason) => self.failed(reason),
        }
    }

    /// The server is meant to run and does not. The icon's menu says so, and so does the app's
    /// own page, which a window left on a page of that server is taken to.
    fn failed(&mut self, reason: String) {
        self.set_local(Local::Failed(reason));
        let here = self.shown() == Shown::Local;
        if let Some(window) = self.window.as_ref().filter(|w| here && on_this_computer(w)) {
            let _ = window.load(SETTINGS);
        }
    }

    // --- what the window shows ------------------------------------------------------------------

    fn shown(&self) -> Shown {
        lock(&self.app.ui).shown.clone()
    }

    fn set_shown(&mut self, shown: Shown) {
        let last = match &shown {
            Shown::Local => Some("local"),
            Shown::Remote(url) => Some(url.as_str()),
            Shown::Settings => None,
        };
        if let Some(last) = last {
            let mut settings = lock(&self.app.settings);
            if settings.last.as_deref() != Some(last) {
                settings.last = Some(last.to_owned());
                self.app.save_settings(&settings);
            }
        }
        lock(&self.app.ui).shown = shown;
        self.refresh_menu();
    }

    /// The Servers menu follows the list and the one the window is on.
    fn refresh_menu(&self) {
        #[cfg(target_os = "macos")]
        if let Some(menu) = &self.app_menu {
            let shown = self.shown();
            let settings = lock(&self.app.settings);
            let place = match &shown {
                Shown::Local => Some(None),
                Shown::Remote(url) => settings
                    .servers
                    .iter()
                    .position(|s| &s.url == url)
                    .map(Some),
                Shown::Settings => None,
            };
            menu.set_servers(settings.media_root.is_some(), &settings.servers, place);
        }
    }

    /// Shows what the window is for: opens it when there is none.
    fn go(&mut self, target: &Target) {
        match self.shown() {
            Shown::Local => self.go_local(target, "/"),
            Shown::Remote(url) => {
                let place = lock(&self.app.settings)
                    .servers
                    .iter()
                    .position(|s| s.url == url);
                match place {
                    Some(index) => self.show(target, &window::connecting(index), false),
                    None => self.show(target, SETTINGS, false),
                }
            }
            Shown::Settings => self.show(target, SETTINGS, false),
        }
    }

    /// The server on this computer, signed in, on its page `to`. While it is not running the
    /// app's own page stands in, says why, and the window follows the server when it is ready.
    fn go_local(&mut self, target: &Target, to: &'static str) {
        self.set_shown(Shown::Local);
        if lock(&self.app.ui).local == Local::Running {
            self.sign_in(to);
        } else {
            self.show(target, SETTINGS, false);
        }
    }

    fn go_remote(&mut self, target: &Target, index: usize) {
        let url = lock(&self.app.settings)
            .servers
            .get(index)
            .map(|s| s.url.clone());
        let Some(url) = url else {
            return;
        };
        lock(&self.app.ui).notice = None;
        self.set_shown(Shown::Remote(url));
        self.show(target, &window::connecting(index), false);
    }

    /// Makes a sign-in link (which asks the server, so off the main thread); `SignIn` brings it
    /// back for the window, which only the event loop may touch.
    fn sign_in(&self, to: &'static str) {
        let (app, proxy) = (Arc::clone(&self.app), self.proxy.clone());
        std::thread::spawn(move || {
            let _ = proxy.send_event(match app.sign_in_url(to) {
                Ok(url) => UserEvent::SignIn(url),
                Err(reason) => UserEvent::OpenFailed(reason),
            });
        });
    }

    /// Loads an address in the window, opening the window when there is none. `signed` marks a
    /// single-use sign-in link, which carries the app's name for the Devices list.
    fn show(&mut self, target: &Target, url: &str, signed: bool) {
        if let Some(window) = &self.window {
            let done = match url.strip_prefix(SETTINGS) {
                _ if signed => window.sign_in(url),
                // Already on the app's own page: only what follows the "#" changes, and the
                // page is told so instead of being loaded again.
                Some(rest) if on_settings(window) => {
                    let hash = serde_json::Value::from(rest.trim_start_matches('#'));
                    window.eval(&format!("location.hash = {hash};"), |_| {})
                }
                _ => window.load(url),
            };
            if let Err(reason) = done {
                self.app
                    .log(&format!("the window could not load {url}: {reason}"));
            }
            return;
        }

        // The window is the app while it is open: a Dock icon and a menu bar.
        self.in_dock(target, true);
        let opening = window::Opening {
            url,
            private: self.app.paths.is_scratch(),
            downloads: self.app.paths.downloads(),
            quiet: self.probing,
        };
        let ours = {
            let app = Arc::clone(&self.app);
            move |url: &str| {
                let port = app.port();
                window::is_ours(url, port, &lock(&app.settings).servers)
            }
        };
        let page = {
            let app = Arc::clone(&self.app);
            move |path: &str| app.page(path)
        };
        let ask = {
            let proxy = self.proxy.clone();
            move |ask| {
                let _ = proxy.send_event(UserEvent::Window(ask));
            }
        };
        match MainWindow::open(target, opening, ours, page, ask) {
            Ok(window) => {
                if !self.probing {
                    window.focus();
                }
                self.app.log("window opened");
                self.window = Some(window);
            }
            Err(reason) => {
                self.app.log(&format!("no window: {reason}"));
                self.in_dock(target, false);
                // A sign-in link has not been used yet: the browser can still take it.
                if signed {
                    self.browse(url.to_owned());
                }
            }
        }
    }

    fn focus(&self) {
        if let Some(window) = self.window.as_ref().filter(|_| !self.probing) {
            window.focus();
        }
    }

    /// An app has a Dock icon and a menu bar of its own while its window is open. Without the
    /// window what is left is the server's icon in the menu bar.
    fn in_dock(&self, target: &Target, shown: bool) {
        #[cfg(target_os = "macos")]
        {
            use tao::platform::macos::{ActivationPolicy, EventLoopWindowTargetExtMacOS};
            target.set_activation_policy_at_runtime(if shown {
                ActivationPolicy::Regular
            } else {
                ActivationPolicy::Accessory
            });
            if let Some(menu) = self.app_menu.as_ref().filter(|_| shown) {
                menu.menu.init_for_nsapp();
            }
        }
        #[cfg(not(target_os = "macos"))]
        let _ = (target, shown);
    }

    /// The window is closed, by its button or by Quit: the page ends, and with it anything that
    /// was playing. A server on this computer stays, with its icon; without one nothing of the
    /// program is left to see, so it ends.
    fn close_window(&mut self, target: &Target, flow: &mut ControlFlow) {
        if self.window.take().is_none() {
            return;
        }
        self.unproven = None;
        self.app.log("window closed");
        #[cfg(feature = "probe")]
        if let Some(probe) = self.probe.as_mut() {
            probe.window_closed();
        }
        if self.icon {
            self.in_dock(target, false);
        } else {
            self.app.shutdown();
            *flow = ControlFlow::Exit;
        }
    }

    /// Quit, as the app's menu, Cmd-Q and the Dock mean it.
    fn quit(&mut self, target: &Target, flow: &mut ControlFlow) {
        if self.look == Look::App && self.icon {
            self.close_window(target, flow);
        } else {
            self.app.shutdown();
            *flow = ControlFlow::Exit;
        }
    }

    fn reopened(&mut self, target: &Target) {
        match self.look {
            Look::Browser => self.browse_signed("/"),
            Look::App if self.window.is_some() => self.focus(),
            Look::App => self.go(target),
        }
    }

    // --- the other servers ----------------------------------------------------------------------

    fn notice(&self, text: impl Into<String>) {
        lock(&self.app.ui).notice = Some(text.into());
    }

    fn add_server(&mut self, target: &Target, typed: &str, name: &str) {
        let origin = match config::origin_of(typed) {
            Ok(origin) => origin,
            Err(reason) => return self.notice(reason),
        };
        if window::is_ours(&origin, self.app.port(), &[]) {
            return self.notice("That is the server on this Mac.");
        }
        let index = {
            let mut settings = lock(&self.app.settings);
            match settings.servers.iter().position(|s| s.url == origin) {
                Some(index) => index,
                None => {
                    let name = match name.trim() {
                        "" => origin
                            .split_once("://")
                            .map_or(origin.as_str(), |(_, host)| host),
                        name => name,
                    };
                    settings.servers.push(Remote {
                        name: name.to_owned(),
                        url: origin.clone(),
                    });
                    self.app.save_settings(&settings);
                    self.unproven = Some(origin);
                    settings.servers.len() - 1
                }
            }
        };
        self.go_remote(target, index);
    }

    fn remove_server(&mut self, index: usize) {
        let removed = {
            let mut settings = lock(&self.app.settings);
            if index >= settings.servers.len() {
                return;
            }
            let removed = settings.servers.remove(index);
            self.app.save_settings(&settings);
            removed
        };
        if self.unproven.as_deref() == Some(&removed.url) {
            self.unproven = None;
        }
        if self.shown() == Shown::Remote(removed.url) {
            self.set_shown(Shown::Settings);
        } else {
            self.refresh_menu();
        }
    }

    /// The first page of a server that was just added has loaded and said what it is called. A
    /// MytView server's pages all end their title with its name; anything else was a wrong
    /// address, and the window is not left on somebody's website.
    fn titled(&mut self, origin: String, title: &str) {
        if self.unproven.as_deref() != Some(&origin) {
            return;
        }
        self.unproven = None;
        if title.contains("MytView") {
            return;
        }
        self.app
            .log(&format!("{origin} is not a MytView server (\"{title}\")"));
        let place = lock(&self.app.settings)
            .servers
            .iter()
            .position(|s| s.url == origin);
        if let Some(index) = place {
            self.remove_server(index);
        }
        self.notice(format!(
            "{origin} answered, but it does not look like a MytView server, so it was not added."
        ));
        if let Some(window) = &self.window {
            let _ = window.load(SETTINGS);
        }
    }

    /// The app's own page asks for something (`pages/settings.html`).
    fn on_page(&mut self, message: &str, target: &Target, flow: &mut ControlFlow) {
        let Ok(message) = serde_json::from_str::<serde_json::Value>(message) else {
            return;
        };
        let text = |key: &str| {
            message
                .get(key)
                .and_then(|v| v.as_str())
                .unwrap_or_default()
        };
        let index = message
            .get("index")
            .and_then(|v| v.as_u64())
            .and_then(|i| usize::try_from(i).ok());
        match (text("do"), index) {
            ("folder", _) => self.choose_folder(),
            ("start", _) => self.start_server(),
            ("stop", _) => self.stop_server(flow),
            ("open-local", _) => self.go_local(target, "/"),
            ("share", _) => self.share(text("name"), text("password")),
            ("unshare", _) => self.set_sharing(false),
            // Two pages of the server that go with sharing: where a TV's code is typed in, and
            // where an invitation for somebody else is made.
            ("link-tv", _) => self.go_local(target, "/link"),
            ("people", _) => self.go_local(target, "/invite"),
            ("open", Some(index)) => self.go_remote(target, index),
            ("add", _) => self.add_server(target, text("url"), text("name")),
            ("remove", Some(index)) => self.remove_server(index),
            ("unreachable", Some(index)) => {
                let Some(server) = lock(&self.app.settings).servers.get(index).cloned() else {
                    return;
                };
                // Only a server that has answered is kept in the list.
                if self.unproven.as_deref() == Some(&server.url) {
                    self.remove_server(index);
                    self.notice(format!(
                        "Nothing answers at {}, so it was not added. Check the address, that the server is running, and that this Mac can reach it.",
                        server.url
                    ));
                } else {
                    self.notice(format!(
                        "Nothing answers at {}. Check that the server is running and that this Mac can reach it.",
                        server.url
                    ));
                }
            }
            ("dismiss", _) => lock(&self.app.ui).notice = None,
            _ => {}
        }
    }

    // --- the browser ----------------------------------------------------------------------------

    /// A file the window saved: Finder opens its folder with the file selected, which is where
    /// somebody who pressed "Download a backup" looks next. A test is only told.
    fn saved(&self, path: std::path::PathBuf) {
        #[cfg(feature = "probe")]
        if let Some(probe) = &self.probe {
            probe.said(&format!("saved {}", path.display()));
            return;
        }
        std::thread::spawn(move || {
            let _ = std::process::Command::new("/usr/bin/open")
                .arg("-R")
                .arg(&path)
                .status();
        });
    }

    /// Opens an address in the person's browser. A test must not open tabs in the browser of
    /// the person at the Mac: it is told what would have been opened.
    fn browse(&self, url: String) {
        #[cfg(feature = "probe")]
        if let Some(probe) = &self.probe {
            probe.said(&format!("external {url}"));
            return;
        }
        let proxy = self.proxy.clone();
        std::thread::spawn(move || {
            if let Err(reason) = open_in_browser(&url) {
                let _ = proxy.send_event(UserEvent::OpenFailed(reason));
            }
        });
    }

    /// The server on this computer in the person's browser, signed in, on its page `to`.
    fn browse_signed(&self, to: &'static str) {
        #[cfg(feature = "probe")]
        if let Some(probe) = &self.probe {
            probe.said(&format!("browser {to}"));
            return;
        }
        let (app, proxy) = (Arc::clone(&self.app), self.proxy.clone());
        std::thread::spawn(move || {
            let opened = app.sign_in_url(to).and_then(|url| open_in_browser(&url));
            if let Err(reason) = opened {
                let _ = proxy.send_event(UserEvent::OpenFailed(reason));
            }
        });
    }

    // --- events ---------------------------------------------------------------------------------

    fn on_user(&mut self, event: UserEvent, target: &Target, flow: &mut ControlFlow) {
        match event {
            UserEvent::Menu(id) => self.on_menu(id.as_ref(), target, flow),
            UserEvent::Booted(result, open_browser) => self.booted(result, open_browser),
            UserEvent::OpenFailed(reason) => {
                self.app.log(&format!("could not open MytView: {reason}"));
                self.items
                    .status
                    .set_text(format!("Could not open: {reason}"));
                if self.look == Look::App {
                    self.notice(format!("MytView could not be opened: {reason}"));
                }
            }
            UserEvent::SignIn(url) => {
                self.show(target, &url, true);
                self.focus();
            }
            UserEvent::Folder(chosen, first) => self.folder_chosen(chosen, first),
            UserEvent::Quit => self.quit(target, flow),
            UserEvent::Titled(origin, title) => self.titled(origin, &title),
            UserEvent::Shared(result) => self.shared(result),
            UserEvent::Window(ask) => match ask {
                window::Ask::Title(title) => {
                    if let Some(window) = &self.window {
                        window.set_title(&title);
                    }
                }
                window::Ask::Load(url) => {
                    if let Some(window) = &self.window {
                        let _ = window.load(&url);
                    }
                }
                window::Ask::External(url) => self.browse(url),
                window::Ask::Saved(path) => self.saved(path),
                window::Ask::Do(message) => self.on_page(&message, target, flow),
                window::Ask::Loaded(url) => {
                    let origin = self
                        .unproven
                        .clone()
                        .filter(|origin| config::within(&url, origin));
                    if let (Some(origin), Some(window)) = (origin, &self.window) {
                        let proxy = self.proxy.clone();
                        let _ = window.eval("document.title", move |title| {
                            let _ = proxy.send_event(UserEvent::Titled(origin.clone(), title));
                        });
                    }
                }
                #[cfg(feature = "probe")]
                window::Ask::Said(text) => {
                    if let Some(probe) = &self.probe {
                        probe.said(&text);
                    }
                }
            },
        }
    }

    fn on_menu(&mut self, id: &str, target: &Target, flow: &mut ControlFlow) {
        match id {
            // The icon's menu.
            "tray.open" => match self.look {
                Look::Browser => self.browse_signed("/"),
                // A window already on this server is brought forward as it is; a new sign-in
                // would be a new session for nothing.
                Look::App => {
                    let there = self.window.as_ref().is_some_and(on_this_computer);
                    if !(there && self.shown() == Shown::Local) {
                        self.go_local(target, "/");
                    }
                    self.focus();
                }
            },
            "tray.browser" => self.browse_signed("/"),
            "tray.libraries" => match self.look {
                Look::Browser => self.browse_signed("/admin/libraries"),
                Look::App => {
                    self.go_local(target, "/admin/libraries");
                    self.focus();
                }
            },
            "tray.backup" => match self.look {
                Look::Browser => self.browse_signed("/admin/backup"),
                Look::App => {
                    self.go_local(target, "/admin/backup");
                    self.focus();
                }
            },
            "tray.share" => {
                self.show(target, &format!("{SETTINGS}#share"), false);
                self.focus();
            }
            "tray.change" => self.choose_folder(),
            "tray.stop" => self.stop_server(flow),
            "tray.quit" => {
                self.app.shutdown();
                *flow = ControlFlow::Exit;
            }

            // The app's menus.
            "app.quit" => self.quit(target, flow),
            "app.settings" | "tray.settings" => {
                self.show(target, SETTINGS, false);
                self.focus();
            }
            #[cfg(target_os = "macos")]
            "app.updates" => {
                // What the updater shows belongs to the app, so the app is there first: a
                // program with no Dock icon gets its update windows behind everything else.
                if self.look == Look::App && self.window.is_none() {
                    self.go(target);
                }
                if let Some(updater) = &self.updater {
                    updater.check();
                }
            }
            "win.browser" => match self.shown() {
                Shown::Local => self.browse_signed("/"),
                Shown::Remote(url) => self.browse(url),
                Shown::Settings => {}
            },
            "srv.local" => {
                self.go_local(target, "/");
                self.focus();
            }
            "srv.add" => {
                self.show(target, &format!("{SETTINGS}#add"), false);
                self.focus();
            }
            other => match other.strip_prefix("srv.").map(str::parse::<usize>) {
                Some(Ok(index)) => {
                    self.go_remote(target, index);
                    self.focus();
                }
                _ => {
                    if let Some(window) = self.window.as_mut() {
                        window.command(other);
                    }
                }
            },
        }
    }

    fn tick(&mut self, target: &Target, flow: &mut ControlFlow) {
        if STOP.load(Ordering::SeqCst) {
            self.app.shutdown();
            *flow = ControlFlow::Exit;
            return;
        }
        #[cfg(feature = "probe")]
        self.probe_tick(target, flow);
        #[cfg(not(feature = "probe"))]
        let _ = target;

        // The app with neither a window nor a server is a program nobody can see or stop.
        if self.look == Look::App && self.window.is_none() && !self.icon {
            self.app.shutdown();
            *flow = ControlFlow::Exit;
            return;
        }

        if self.last_check.elapsed() < Duration::from_secs(1)
            || self.app.booting.load(Ordering::SeqCst)
        {
            return;
        }
        self.last_check = Instant::now();
        let ended = lock(&self.app.server)
            .as_mut()
            .and_then(|server| server.exited());
        if let Some(exit) = ended {
            self.app
                .log(&format!("the server stopped by itself ({exit})"));
            self.app.shutdown();
            if self.restarts < MAX_RESTARTS {
                self.restarts += 1;
                self.boot(false);
            } else {
                self.failed("it stopped and could not be started again (see desktop.log)".into());
            }
        }
    }

    #[cfg(feature = "probe")]
    fn probe_tick(&mut self, target: &Target, flow: &mut ControlFlow) {
        use crate::probe::Wants;
        let wants = match self.probe.as_mut() {
            Some(probe) => probe.tick(self.window.as_mut()),
            None => return,
        };
        match wants {
            Some(Wants::Close) => self.close_window(target, flow),
            Some(Wants::Open) => self.reopened(target),
            // Through the same door as a real choice from a menu.
            Some(Wants::Menu(id)) => {
                let _ = self.proxy.send_event(UserEvent::Menu(MenuId::new(id)));
            }
            Some(Wants::State(out)) => {
                let state = serde_json::json!({
                    "icon": self.icon,
                    "window": self.window.is_some(),
                    "url": self.window.as_ref().and_then(|w| w.url()),
                    "app": self.app.state(),
                });
                crate::probe::put(&out, &state.to_string());
            }
            None => {}
        }
    }
}

/// True when the window is on the app's own page.
fn on_settings(window: &MainWindow) -> bool {
    window
        .url()
        .is_some_and(|url| config::within(&url, SETTINGS))
}

/// True when the window is on a page of a server on this computer, whatever port it had.
fn on_this_computer(window: &MainWindow) -> bool {
    window.url().is_some_and(|url| {
        url.starts_with("http://127.0.0.1:") || url.starts_with("http://localhost:")
    })
}

fn build_tray(app: &App, menu: &Menu) -> Option<TrayIcon> {
    let mut builder = TrayIconBuilder::new()
        .with_tooltip("MytView Desktop")
        .with_menu(Box::new(menu.clone()));
    builder = match app.res.tray_png.as_deref().and_then(load_icon) {
        #[cfg(target_os = "macos")]
        Some(icon) => builder.with_icon_templated(icon),
        #[cfg(not(target_os = "macos"))]
        Some(icon) => builder.with_icon(icon),
        // No image (a development run): a text item still gives the menu somewhere to live.
        None => builder.with_title("MytView"),
    };
    match builder.build() {
        Ok(tray) => Some(tray),
        Err(e) => {
            app.log(&format!("no menu bar icon: {e}"));
            None
        }
    }
}

/// The menu bar image: the brand's play mark, drawn by the system as a template (its alpha only),
/// at two pixels per point.
fn load_icon(path: &Path) -> Option<Icon> {
    let file = std::io::BufReader::new(std::fs::File::open(path).ok()?);
    let mut decoder = png::Decoder::new(file);
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().ok()?;
    let mut pixels = vec![0; reader.output_buffer_size()?];
    let info = reader.next_frame(&mut pixels).ok()?;
    if info.color_type != png::ColorType::Rgba || info.bit_depth != png::BitDepth::Eight {
        return None;
    }
    pixels.truncate(info.buffer_size());
    Icon::from_rgba_with_scale(pixels, info.width, info.height, 2.0).ok()
}

/// Asks for the media folder and reports the answer as an event.
///
/// Never from inside the event handler. The dialog runs a loop of its own until it is
/// answered, and an order to quit that arrives meanwhile (the Dock's Quit, a restart of the
/// Mac, an update being installed) would find the handler busy: the windowing library then
/// waits for the handler forever and the app never ends. Measured 2026-12-25 on the app as
/// it was (`docs/desktop-server-design.md`, "Updates"). Queued on the main thread, the
/// dialog opens once the handler has returned, and the app quits from it like any other.
fn ask_folder(proxy: &EventLoopProxy<UserEvent>, current: Option<PathBuf>, first: bool) {
    let proxy = proxy.clone();
    let ask = move || {
        let mut dialog =
            rfd::FileDialog::new().set_title("Choose the folder that holds your videos");
        if let Some(current) = &current {
            dialog = dialog.set_directory(current);
        }
        let _ = proxy.send_event(UserEvent::Folder(dialog.pick_folder(), first));
    };
    #[cfg(target_os = "macos")]
    dispatch2::DispatchQueue::main().exec_async(ask);
    #[cfg(not(target_os = "macos"))]
    ask();
}
