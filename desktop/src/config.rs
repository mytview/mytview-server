//! Where things live on disk, and the shell's own settings file.

use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};

/// The port the Docker image uses too. If it is taken the shell takes the next free one.
pub const DEFAULT_PORT: u16 = 8700;

/// The identifier of the app people install. An app built under any other is a test copy
/// (`package.sh --scratch`).
pub const RELEASE_ID: &str = "com.mytview.desktop";

/// The identifier of the app this program is running inside, if it is inside one.
#[cfg(target_os = "macos")]
fn bundle_id() -> Option<String> {
    objc2_foundation::NSBundle::mainBundle()
        .bundleIdentifier()
        .map(|id| id.to_string())
}
#[cfg(not(target_os = "macos"))]
fn bundle_id() -> Option<String> {
    None
}

/// The version of the app this program is running inside (what its Info.plist says, which
/// `package.sh` takes from the server's), or the shell's own in a development run.
pub fn app_version() -> String {
    #[cfg(target_os = "macos")]
    {
        use objc2::rc::Retained;
        use objc2_foundation::{NSBundle, NSString};
        let key = NSString::from_str("CFBundleShortVersionString");
        // SAFETY: NSBundle's method; for this key the value is a string when there is one.
        let version: Option<Retained<NSString>> = unsafe {
            objc2::msg_send![&*NSBundle::mainBundle(), objectForInfoDictionaryKey: &*key]
        };
        if let Some(version) = version {
            return version.to_string();
        }
    }
    env!("CARGO_PKG_VERSION").to_owned()
}

/// The folders the shell and the server write to. Nothing is ever written under the media folder.
pub struct Paths {
    /// Settings, both databases and the logs. Durable.
    pub data: PathBuf,
    /// HLS segments and the image cache. Disposable.
    pub cache: PathBuf,
}

impl Paths {
    /// `MYTVIEW_DESKTOP_HOME` puts everything under one folder (tests, a second copy for development).
    pub fn resolve() -> io::Result<Paths> {
        let paths = if let Some(home) = std::env::var_os("MYTVIEW_DESKTOP_HOME") {
            let home = PathBuf::from(home);
            Paths {
                data: home.join("data"),
                cache: home.join("cache"),
            }
        } else {
            // A test copy is told its folder by its own Info.plist, which macOS reads when it
            // opens an app. Started some way that loses that, it stops here: it must never open
            // what the installed app keeps.
            if let Some(id) = bundle_id().filter(|id| id != RELEASE_ID) {
                return Err(io::Error::other(format!(
                    "{id} is a test copy and MYTVIEW_DESKTOP_HOME is not set"
                )));
            }
            let home = PathBuf::from(
                std::env::var_os("HOME").ok_or_else(|| io::Error::other("HOME is not set"))?,
            );
            Paths {
                data: home.join("Library/Application Support/MytView"),
                cache: home.join("Library/Caches/MytView"),
            }
        };
        fs::create_dir_all(&paths.data)?;
        fs::create_dir_all(&paths.cache)?;
        Ok(paths)
    }

    /// True when `MYTVIEW_DESKTOP_HOME` moved everything: a test, or a second copy. Such a run
    /// keeps out of what the installed app keeps elsewhere (the web view's cookies).
    pub fn is_scratch(&self) -> bool {
        std::env::var_os("MYTVIEW_DESKTOP_HOME").is_some()
    }

    /// Where the window saves a file a page offers, when that is not the person's own Downloads
    /// folder: a test or a second copy keeps its files inside its own folder too.
    pub fn downloads(&self) -> Option<PathBuf> {
        std::env::var_os("MYTVIEW_DESKTOP_HOME").map(|home| PathBuf::from(home).join("Downloads"))
    }

    pub fn settings_file(&self) -> PathBuf {
        self.data.join("settings.json")
    }
    pub fn pid_file(&self) -> PathBuf {
        self.data.join("server.pid")
    }
    pub fn server_log(&self) -> PathBuf {
        self.data.join("server.log")
    }
    pub fn shell_log(&self) -> PathBuf {
        self.data.join("desktop.log")
    }
}

/// What the app is made of: the Node runtime, the built server, and ffmpeg. Inside
/// `MytView Desktop.app` the programs sit in `Contents/Helpers` (where macOS expects an app's
/// helper programs) and the server in `Contents/Resources/server`; a development run names them
/// with `MYTVIEW_NODE`, `MYTVIEW_SERVER_DIR` and, optionally, `MYTVIEW_FFMPEG_DIR`.
pub struct Resources {
    pub node: PathBuf,
    /// Holds `build/`, `scripts/start.mjs` and `node_modules/`.
    pub server_dir: PathBuf,
    /// The folder with the app's own `ffmpeg` and `ffprobe`, when it has them. Without it the
    /// server looks where Homebrew and manual installs put ffmpeg (a development run).
    pub tools_dir: Option<PathBuf>,
    /// The menu bar image, when there is one.
    pub tray_png: Option<PathBuf>,
}

impl Resources {
    pub fn resolve() -> Result<Resources, String> {
        let contents = std::env::current_exe()
            .ok()
            .and_then(|exe| exe.parent().map(Path::to_path_buf)) // Contents/MacOS
            .and_then(|macos| macos.parent().map(Path::to_path_buf))
            .filter(|contents| contents.join("Resources/server/build/index.js").is_file());
        let bundled = contents.as_ref().map(|contents| contents.join("Resources"));
        let helpers = contents.as_ref().map(|contents| contents.join("Helpers"));

        let node = match (std::env::var_os("MYTVIEW_NODE"), &helpers) {
            (Some(node), _) => PathBuf::from(node),
            (None, Some(helpers)) => helpers.join("node"),
            (None, None) => {
                return Err("MYTVIEW_NODE is not set and this is not an app bundle".into());
            }
        };
        let server_dir = match (std::env::var_os("MYTVIEW_SERVER_DIR"), &bundled) {
            (Some(dir), _) => PathBuf::from(dir),
            (None, Some(res)) => res.join("server"),
            (None, None) => {
                return Err("MYTVIEW_SERVER_DIR is not set and this is not an app bundle".into());
            }
        };
        if !node.is_file() {
            return Err(format!("the Node runtime is missing: {}", node.display()));
        }
        if !server_dir.join("build/index.js").is_file() {
            return Err(format!(
                "the server build is missing: {}",
                server_dir.join("build").display()
            ));
        }
        let tray_png = std::env::var_os("MYTVIEW_TRAY_PNG")
            .map(PathBuf::from)
            .or_else(|| bundled.as_ref().map(|res| res.join("tray.png")))
            .filter(|p| p.is_file());
        let tools_dir = std::env::var_os("MYTVIEW_FFMPEG_DIR")
            .map(PathBuf::from)
            .or(helpers)
            .filter(|dir| dir.join("ffmpeg").is_file() && dir.join("ffprobe").is_file());
        Ok(Resources {
            node,
            server_dir,
            tools_dir,
            tray_png,
        })
    }
}

/// How MytView is shown. The settings file says `"look": "browser"` for the first of the two;
/// anything else there, or nothing, is the second.
///
/// (While the window was a trial the file said `"window": true` or `false`. Every file of that
/// time says `false` whether or not anybody chose it, so that key is no longer read.)
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub enum Look {
    /// A menu bar icon and the person's browser, and no window: what the app was before it had
    /// one. Kept as the way back on a computer where the window does not work.
    Browser,
    /// The app is a window in the Dock and the server is an icon in the menu bar (`shell.rs`).
    #[default]
    App,
}

impl Look {
    fn from_json(value: Option<&serde_json::Value>) -> Look {
        match value.and_then(|v| v.as_str()) {
            Some("browser") => Look::Browser,
            _ => Look::App,
        }
    }

    fn to_json(self) -> serde_json::Value {
        match self {
            Look::Browser => "browser",
            Look::App => "app",
        }
        .into()
    }
}

/// A MytView server that is not the one on this computer. To the window it is an address: its own
/// sign-in page signs the person in, and the web view keeps its session. Nothing else is stored.
#[derive(Clone, Debug, PartialEq)]
pub struct Remote {
    pub name: String,
    /// `http://host:port` or `https://host`, nothing after it.
    pub url: String,
}

/// What a person typed as a server's address, as `scheme://host[:port]`.
///
/// Without a scheme, a number, a bare name or a name that only a home network knows gets `http`
/// (that is how a MytView server on a home network is reached), and anything else gets `https`.
pub fn origin_of(typed: &str) -> Result<String, String> {
    let typed = typed.trim();
    let (scheme, rest) = match typed.split_once("://") {
        Some((scheme, rest)) => (scheme.to_ascii_lowercase(), rest),
        None => (String::new(), typed),
    };
    let host_port = rest
        .split(['/', '?', '#'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    let host = match host_port.strip_prefix('[') {
        // An IPv6 address keeps its colons inside the brackets.
        Some(v6) => v6.split(']').next().unwrap_or_default(),
        None => host_port.split(':').next().unwrap_or_default(),
    };
    let plain = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '-' | ':' | '[' | ']');
    if host.is_empty() || !host_port.chars().all(plain) {
        return Err("That does not look like an address.".into());
    }
    let scheme = match scheme.as_str() {
        "http" | "https" => scheme,
        "" => {
            let home = host.parse::<std::net::Ipv4Addr>().is_ok()
                || host_port.starts_with('[')
                || !host.contains('.')
                || [".local", ".lan", ".home", ".internal"]
                    .iter()
                    .any(|end| host.ends_with(end));
            if home { "http" } else { "https" }.to_owned()
        }
        _ => return Err("That does not look like an address.".into()),
    };
    // The port a scheme has anyway is not part of how a browser writes the address.
    let usual = if scheme == "http" { ":80" } else { ":443" };
    let host_port = host_port.strip_suffix(usual).unwrap_or(&host_port);
    Ok(format!("{scheme}://{host_port}"))
}

/// True when `url` is `origin` or something under it. "http://host:87001/" also starts with
/// "http://host:8700": what follows the origin must end it.
pub fn within(url: &str, origin: &str) -> bool {
    url.strip_prefix(origin)
        .is_some_and(|rest| rest.is_empty() || rest.starts_with(['/', '?', '#']))
}

/// The shell's settings. The password and the token are the local owner's: see
/// `docs/desktop-server-design.md`, "Shortcuts the proof of concept takes".
#[derive(Clone)]
pub struct Settings {
    pub media_root: Option<PathBuf>,
    pub port: u16,
    /// The owner's name: "local" until the person chooses one. Empty when it is not known (the
    /// accounts came from somewhere else, `account::ensure_owner`).
    pub username: String,
    /// The password the app made for the owner. None before the first start, and for good once
    /// the owner's password is the person's own.
    pub password: Option<String>,
    pub token: Option<String>,
    /// The owner's name and password are the person's own (chosen in "Share on My Network"). The
    /// shell then knows no password: it keeps the token it is signed in with, and when that is
    /// taken away the server's sign-in page asks, as for any other server.
    pub own_password: bool,
    /// "Share on My Network": the server listens on the network, not on this computer only.
    pub share: bool,
    /// Whether MytView opens in the app's own window or in the browser.
    pub look: Look,
    /// Whether a server runs on this computer. On unless the person turned it off ("Stop
    /// Server"), and it stays off until they start it again.
    pub server: bool,
    /// The other servers the window can show.
    pub servers: Vec<Remote>,
    /// What the window showed last: "local" or a server's address.
    pub last: Option<String>,
}

impl Default for Settings {
    fn default() -> Settings {
        Settings {
            media_root: None,
            port: DEFAULT_PORT,
            username: "local".into(),
            password: None,
            token: None,
            own_password: false,
            share: false,
            look: Look::App,
            server: true,
            servers: Vec::new(),
            last: None,
        }
    }
}

impl Settings {
    pub fn load(path: &Path) -> Settings {
        let value: serde_json::Value = fs::read(path)
            .ok()
            .and_then(|bytes| serde_json::from_slice(&bytes).ok())
            .unwrap_or_default();
        let text = |key: &str| value.get(key).and_then(|v| v.as_str()).map(str::to_owned);
        let flag = |key: &str| value.get(key).and_then(|v| v.as_bool()).unwrap_or(false);
        Settings {
            media_root: text("mediaRoot").map(PathBuf::from),
            port: value
                .get("port")
                .and_then(|v| v.as_u64())
                .and_then(|p| u16::try_from(p).ok())
                .unwrap_or(DEFAULT_PORT),
            username: text("username").unwrap_or_else(|| "local".into()),
            password: text("password"),
            token: text("token"),
            own_password: flag("ownPassword"),
            share: flag("share"),
            look: Look::from_json(value.get("look")),
            server: value
                .get("server")
                .and_then(|v| v.as_bool())
                .unwrap_or(true),
            servers: value
                .get("servers")
                .and_then(|v| v.as_array())
                .map(|list| {
                    list.iter()
                        .filter_map(|entry| {
                            let url = origin_of(entry.get("url")?.as_str()?).ok()?;
                            let name = entry.get("name").and_then(|n| n.as_str());
                            Some(Remote {
                                name: name.unwrap_or(&url).to_owned(),
                                url,
                            })
                        })
                        .collect()
                })
                .unwrap_or_default(),
            last: text("lastServer"),
        }
    }

    /// True when a server is meant to run on this computer: it has a folder and was not turned off.
    pub fn serves(&self) -> bool {
        self.server && self.media_root.is_some()
    }

    /// True before the very first start: no owner has been made yet.
    pub fn first_start(&self) -> bool {
        self.password.is_none() && self.token.is_none() && !self.own_password
    }

    /// Written to a temporary file first and renamed, readable by this user only: it holds the
    /// owner's password.
    pub fn save(&self, path: &Path) -> io::Result<()> {
        let value = serde_json::json!({
          "mediaRoot": self.media_root.as_ref().map(|p| p.to_string_lossy().into_owned()),
          "port": self.port,
          "username": self.username,
          "password": self.password,
          "token": self.token,
          "ownPassword": self.own_password,
          "share": self.share,
          "look": self.look.to_json(),
          "server": self.server,
          "servers": self.servers.iter()
              .map(|s| serde_json::json!({ "name": s.name, "url": s.url }))
              .collect::<Vec<_>>(),
          "lastServer": self.last,
        });
        let tmp = path.with_extension("json.tmp");
        {
            let mut options = fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            let mut file = options.open(&tmp)?;
            file.write_all(&serde_json::to_vec_pretty(&value).unwrap_or_default())?;
            file.sync_all()?;
        }
        fs::rename(&tmp, path)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn settings_round_trip_and_are_private() {
        let dir = std::env::temp_dir().join(format!("mytview-desktop-test-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let file = dir.join("settings.json");

        let fresh = Settings::load(&file);
        assert_eq!(fresh.port, DEFAULT_PORT);
        assert_eq!(fresh.username, "local");
        assert!(fresh.media_root.is_none() && fresh.password.is_none() && fresh.token.is_none());
        assert!(!fresh.share && !fresh.own_password && fresh.first_start());
        assert_eq!(fresh.look, Look::App, "the window is what the app is");
        assert!(fresh.server && fresh.servers.is_empty() && fresh.last.is_none());
        assert!(!fresh.serves(), "no folder, so nothing to serve yet");

        let saved = Settings {
            media_root: Some(PathBuf::from("/Volumes/Media/My Videos")),
            port: 8701,
            username: "local".into(),
            password: Some("secret".into()),
            token: Some("tok".into()),
            own_password: false,
            share: true,
            look: Look::Browser,
            server: false,
            servers: vec![Remote {
                name: "Living room".into(),
                url: "http://192.168.1.20:8700".into(),
            }],
            last: Some("http://192.168.1.20:8700".into()),
        };
        saved.save(&file).unwrap();
        let back = Settings::load(&file);
        assert_eq!(back.media_root, saved.media_root);
        assert_eq!(back.port, 8701);
        assert_eq!(back.password.as_deref(), Some("secret"));
        assert_eq!(back.token.as_deref(), Some("tok"));
        assert!(back.share && !back.own_password && !back.first_start());
        assert_eq!(
            back.look,
            Look::Browser,
            "the way back is kept when it was chosen"
        );
        assert!(!back.server && !back.serves());
        assert_eq!(back.servers, saved.servers);
        assert_eq!(back.last, saved.last);
        // What the trial wrote is not read: a file of that time says `false` whether or not
        // anybody chose it, and the window is what the app is now.
        for trial in ["false", "true", "\"dock\""] {
            let text = format!(r#"{{"mediaRoot": "/m", "window": {trial}}}"#);
            fs::write(&file, text).unwrap();
            let old = Settings::load(&file);
            assert_eq!(old.look, Look::App, "window: {trial}");
            assert!(old.serves(), "a file from before the switch existed serves");
            assert!(!old.share, "and it is not shared: that is always asked for");
        }
        // An owner with a password of their own: no password is kept, and that is not a first start.
        let own = Settings {
            username: "Sam".into(),
            password: None,
            token: None,
            own_password: true,
            ..saved.clone()
        };
        own.save(&file).unwrap();
        let own = Settings::load(&file);
        assert!(own.own_password && own.password.is_none() && !own.first_start());
        assert_eq!(own.username, "Sam");
        saved.save(&file).unwrap();

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(&file).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_typed_address_becomes_an_origin() {
        for (typed, origin) in [
            ("192.168.1.20:8700", "http://192.168.1.20:8700"),
            (
                "  http://192.168.1.20:8700/login?next=/ ",
                "http://192.168.1.20:8700",
            ),
            ("nas:8700", "http://nas:8700"),
            ("nas.local:8700", "http://nas.local:8700"),
            ("localhost:8701", "http://localhost:8701"),
            ("mytview.example.com", "https://mytview.example.com"),
            (
                "HTTPS://MytView.Example.com:443/",
                "https://mytview.example.com",
            ),
            ("http://example.com:80", "http://example.com"),
            ("http://example.com:8080/x", "http://example.com:8080"),
            ("[fd00::1]:8700", "http://[fd00::1]:8700"),
        ] {
            assert_eq!(origin_of(typed).as_deref(), Ok(origin), "{typed}");
        }
        for wrong in [
            "",
            "   ",
            "ftp://example.com",
            "http://",
            "exa mple.com",
            "user@example.com",
        ] {
            assert!(origin_of(wrong).is_err(), "{wrong}");
        }
    }

    #[test]
    fn an_address_is_within_its_origin_only() {
        let origin = "http://127.0.0.1:8700";
        for ours in [
            origin,
            "http://127.0.0.1:8700/",
            "http://127.0.0.1:8700/video/a?t=1",
            "http://127.0.0.1:8700?next=/",
            "http://127.0.0.1:8700#x",
        ] {
            assert!(within(ours, origin), "{ours}");
        }
        for theirs in [
            "http://127.0.0.1:87001/",
            "http://127.0.0.1:8700.example.com/",
            "https://127.0.0.1:8700/",
            "http://127.0.0.1:8701/",
        ] {
            assert!(!within(theirs, origin), "{theirs}");
        }
    }
}
