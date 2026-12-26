//! MytView Desktop: an app that runs the MytView server on this computer and shows it.
//!
//! The app is a window of its own in the Dock, drawn by the system's web view, and the server is
//! an icon in the menu bar: this program starts the server, keeps it running, signs the window
//! in, and can show other MytView servers too. See `shell.rs` and `window.rs`.
//! Design of record: `docs/desktop-server-design.md`.
//!
//! `--headless` runs the same start, sign-in and stop without the menu bar icon. It prints
//! `READY <port>` and `URL <sign-in link>` and stops on SIGTERM or SIGINT. Tests use it.

mod account;
mod config;
mod http;
#[cfg(feature = "probe")]
mod probe;
#[cfg(target_os = "macos")]
mod quit;
mod server;
mod shell;
#[cfg(target_os = "macos")]
mod updates;
mod window;

use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant};

use config::{Paths, Resources, Settings};
use server::{Owner, Server};

/// Set by SIGTERM and SIGINT, so that being told to stop also stops the server.
static STOP: AtomicBool = AtomicBool::new(false);

extern "C" fn on_signal(_signal: libc::c_int) {
    STOP.store(true, Ordering::SeqCst);
}

fn install_signal_handlers() {
    let handler = on_signal as extern "C" fn(libc::c_int) as libc::sighandler_t;
    // SAFETY: the handler only stores to an atomic, which is allowed inside a signal handler.
    unsafe {
        libc::signal(libc::SIGTERM, handler);
        libc::signal(libc::SIGINT, handler);
    }
}

/// A poisoned lock only means another thread panicked; the data is still what we want.
fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

/// The server on this computer, as the menu bar icon and the app's own page say it.
#[derive(Clone, Debug, PartialEq)]
enum Local {
    /// Not running, and not meant to: no folder yet, or the person stopped it.
    Off,
    Starting,
    Running,
    /// Meant to run and does not, with the reason.
    Failed(String),
}

/// What the app's window is for at the moment.
#[derive(Clone, Debug, PartialEq)]
enum Shown {
    /// No server: the app's own page.
    Settings,
    /// The server on this computer.
    Local,
    /// Another server, by its address.
    Remote(String),
}

/// What the app's own page shows besides the settings (`pages/settings.html`).
struct Ui {
    local: Local,
    shown: Shown,
    /// Something that went wrong, said on the page until it is dismissed.
    notice: Option<String>,
    /// True while the owner is being given the name and password the person chose.
    busy: bool,
}

struct App {
    paths: Paths,
    res: Resources,
    /// The name this computer answers to on its own network ("Sams-MacBook.local"), when it
    /// has one. Read once: it is on the page that says how other devices connect.
    host_name: Option<String>,
    settings: Mutex<Settings>,
    server: Mutex<Option<Server>>,
    /// True while `boot` runs, so the watchdog does not also react to a start that fails.
    booting: AtomicBool,
    ui: Mutex<Ui>,
}

impl App {
    fn log(&self, line: &str) {
        let seconds = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_secs())
            .unwrap_or_default();
        eprintln!("[mytview-desktop] {line}");
        if let Ok(mut file) = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.paths.shell_log())
        {
            let _ = writeln!(file, "{seconds} {line}");
        }
    }

    /// Starts the server and makes sure the owner is signed in. Blocks for as long as the server
    /// takes to answer, so call it off the main thread.
    fn boot(&self) -> Result<u16, String> {
        self.booting.store(true, Ordering::SeqCst);
        let result = self.boot_inner();
        self.booting.store(false, Ordering::SeqCst);
        if let Err(reason) = &result {
            self.log(&format!("start failed: {reason}"));
            self.shutdown();
        }
        result
    }

    fn boot_inner(&self) -> Result<u16, String> {
        let (media_root, preferred, shared, owner) = {
            let settings = lock(&self.settings);
            let owner = if settings.own_password {
                Owner::Own
            } else {
                Owner::AppMade
            };
            (
                settings.media_root.clone(),
                settings.port,
                settings.share,
                owner,
            )
        };
        let media_root = media_root.ok_or("no media folder has been chosen")?;
        if !media_root.is_dir() {
            return Err(format!(
                "the media folder is not available: {}",
                media_root.display()
            ));
        }
        server::stop_leftover(&self.paths);
        let port = server::free_port(preferred).ok_or("no free port")?;

        let started = Server::start(&self.res, &self.paths, &media_root, port, owner, shared)
            .map_err(|e| format!("could not start the server: {e}"))?;
        *lock(&self.server) = Some(started);
        // "0.0.0.0" is every address this computer has: the network can reach it.
        self.log(&format!(
            "server started on {}:{port}, media folder {}",
            if shared { "0.0.0.0" } else { "127.0.0.1" },
            media_root.display()
        ));

        // Wait for the first answer without holding the lock, so Quit stays responsive meanwhile.
        let deadline = Instant::now() + Duration::from_secs(30);
        loop {
            match lock(&self.server).as_mut() {
                Some(server) => {
                    if let Some(status) = server.exited() {
                        return Err(format!("the server stopped while starting ({status})"));
                    }
                }
                None => return Err("stopped while starting".into()),
            }
            if server::answers(port) {
                break;
            }
            if Instant::now() >= deadline {
                return Err("the server did not answer in time".into());
            }
            std::thread::sleep(Duration::from_millis(150));
        }

        let mut settings = lock(&self.settings);
        account::ensure_owner(&mut settings, &self.paths.settings_file(), port)?;
        self.log(if settings.token.is_some() {
            "ready, owner signed in"
        } else {
            "ready; the owner's password is their own, so the sign-in page asks for it"
        });
        Ok(port)
    }

    fn shutdown(&self) {
        let taken = lock(&self.server).take();
        if let Some(mut server) = taken {
            server.stop(&self.paths);
            self.log("server stopped");
        }
    }

    fn port(&self) -> Option<u16> {
        lock(&self.server).as_ref().map(|server| server.port)
    }

    /// A fresh single-use link that opens MytView signed in as the owner, on the page `to`.
    fn sign_in_url(&self, to: &str) -> Result<String, String> {
        let port = self.port().ok_or("MytView is not running")?;
        let mut settings = lock(&self.settings);
        account::sign_in_url(&mut settings, &self.paths.settings_file(), port, to)
    }

    /// "Share on My Network", step 1 (`account::make_own`). Asks the server, so off the main thread.
    fn make_own(&self, name: &str, password: &str) -> Result<(), String> {
        let port = self.port().ok_or("MytView is not running")?;
        let mut settings = lock(&self.settings);
        account::make_own(
            &mut settings,
            &self.paths.settings_file(),
            port,
            name,
            password,
        )
    }

    fn save_settings(&self, settings: &Settings) {
        if let Err(e) = settings.save(&self.paths.settings_file()) {
            self.log(&format!("could not save the settings: {e}"));
        }
    }

    /// The app's own page and the state it draws, for the window (`window.rs`, `SETTINGS`).
    fn page(&self, path: &str) -> Option<(&'static str, Vec<u8>)> {
        match path {
            "/settings" => Some((
                "text/html; charset=utf-8",
                include_bytes!("pages/settings.html").to_vec(),
            )),
            "/state.json" => Some(("application/json", self.state().to_string().into_bytes())),
            _ => None,
        }
    }

    /// What the app's own page draws. Also what a test reads to see what the shell thinks.
    fn state(&self) -> serde_json::Value {
        let port = self.port();
        // Always in this order, and nowhere else are the two held together.
        let settings = lock(&self.settings);
        let ui = lock(&self.ui);
        // Where other devices find a shared server: by this computer's number on the network,
        // and by its name, which stays when the number changes.
        let reach = |host: String| port.map(|port| format!("http://{host}:{port}"));
        let shared = settings.share && ui.local == Local::Running;
        let address = lan_address()
            .filter(|_| shared)
            .and_then(|ip| reach(ip.to_string()));
        let also = self.host_name.clone().filter(|_| shared).and_then(reach);
        let (state, detail) = match &ui.local {
            _ if settings.media_root.is_none() => ("none", ""),
            Local::Off => ("off", ""),
            Local::Starting => ("starting", ""),
            Local::Running => ("running", ""),
            Local::Failed(reason) => ("failed", reason.as_str()),
        };
        serde_json::json!({
            "version": config::app_version(),
            "firstRun": settings.media_root.is_none() && settings.servers.is_empty(),
            "local": {
                "state": state,
                "detail": detail,
                "folder": settings.media_root.as_ref().map(|p| p.to_string_lossy().into_owned()),
                // "Share on My Network": on or off, whether turning it on first asks for a name
                // and a password (the owner still has the app's), and while that is being done.
                "shared": settings.share,
                "ownPassword": settings.own_password,
                "busy": ui.busy,
                "account": Some(settings.username.as_str()).filter(|name| settings.own_password && !name.is_empty()),
                "address": address,
                "also": also,
            },
            "servers": settings.servers.iter()
                .map(|s| serde_json::json!({ "name": s.name, "url": s.url }))
                .collect::<Vec<_>>(),
            "shown": match &ui.shown {
                Shown::Settings => "settings",
                Shown::Local => "local",
                Shown::Remote(url) => url.as_str(),
            },
            "notice": ui.notice,
        })
    }
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    if args.iter().any(|a| a == "--version") {
        println!("mytview-desktop {}", env!("CARGO_PKG_VERSION"));
        return;
    }

    let (paths, res) = match (Paths::resolve(), Resources::resolve()) {
        (Ok(paths), Ok(res)) => (paths, res),
        (Err(e), _) => fail(&format!("cannot use the data folder: {e}")),
        (_, Err(e)) => fail(&e),
    };
    let mut settings = Settings::load(&paths.settings_file());
    if settings.media_root.is_none() {
        // For development and tests; the app itself asks with a folder dialog.
        settings.media_root = std::env::var_os("MYTVIEW_MEDIA_ROOT").map(PathBuf::from);
    }

    install_signal_handlers();
    let app = Arc::new(App {
        paths,
        res,
        host_name: host_name(),
        settings: Mutex::new(settings),
        server: Mutex::new(None),
        booting: AtomicBool::new(false),
        ui: Mutex::new(Ui {
            local: Local::Off,
            shown: Shown::Settings,
            notice: None,
            busy: false,
        }),
    });

    if args.iter().any(|a| a == "--headless") {
        std::process::exit(run_headless(&app));
    }
    shell::run(app);
}

fn fail(reason: &str) -> ! {
    eprintln!("[mytview-desktop] {reason}");
    std::process::exit(1)
}

fn run_headless(app: &App) -> i32 {
    let port = match app.boot() {
        Ok(port) => port,
        Err(_) => return 1,
    };
    println!("READY {port}");
    match app.sign_in_url("/") {
        Ok(url) => println!("URL {url}"),
        Err(reason) => {
            app.log(&format!("no sign-in link: {reason}"));
            app.shutdown();
            return 1;
        }
    }
    let _ = std::io::stdout().flush();

    let mut code = 0;
    while !STOP.load(Ordering::SeqCst) {
        let ended = lock(&app.server)
            .as_mut()
            .and_then(|server| server.exited());
        if let Some(status) = ended {
            app.log(&format!("the server stopped by itself ({status})"));
            code = 1;
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    app.shutdown();
    code
}

fn open_in_browser(url: &str) -> Result<(), String> {
    let status = std::process::Command::new("/usr/bin/open")
        .arg(url)
        .status()
        .map_err(|e| e.to_string())?;
    if status.success() {
        Ok(())
    } else {
        Err(format!("open exited with {status}"))
    }
}

/// This computer's address on the network it reaches the world through, if it is on one.
///
/// Nothing is sent: connecting a datagram socket only asks the system which of this computer's
/// addresses it would use for that destination (an address reserved for documentation).
fn lan_address() -> Option<std::net::Ipv4Addr> {
    let socket = std::net::UdpSocket::bind((std::net::Ipv4Addr::UNSPECIFIED, 0)).ok()?;
    socket
        .connect((std::net::Ipv4Addr::new(192, 0, 2, 1), 9))
        .ok()?;
    match socket.local_addr().ok()?.ip() {
        std::net::IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => Some(ip),
        _ => None,
    }
}

/// The name other devices on the same network can use for this computer ("Sams-MacBook.local").
/// macOS keeps it apart from the computer's display name; `scutil` is how it is asked for.
#[cfg(target_os = "macos")]
fn host_name() -> Option<String> {
    let out = std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "LocalHostName"])
        .output()
        .ok()?;
    let name = String::from_utf8(out.stdout).ok()?;
    let name = name.trim();
    let plain = |c: char| c.is_ascii_alphanumeric() || c == '-';
    (out.status.success() && !name.is_empty() && name.chars().all(plain))
        .then(|| format!("{name}.local"))
}
#[cfg(not(target_os = "macos"))]
fn host_name() -> Option<String> {
    None
}

fn folder_label(folder: Option<&Path>) -> String {
    match folder {
        Some(path) => format!("Media folder: {}", path.display()),
        None => "No media folder chosen".into(),
    }
}
