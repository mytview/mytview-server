//! Starting, watching and stopping the MytView server process.
//!
//! The server is the ordinary Node build, unchanged. It runs in its own process group so that
//! stopping it also stops the ffmpeg processes it starts for live HLS.

use std::fs;
use std::io;
use std::net::{Ipv4Addr, TcpListener};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use crate::config::{Paths, Resources};
use crate::http;

pub struct Server {
    child: Child,
    pub port: u16,
}

/// Whose the owner's password is when the server starts.
#[derive(Clone, Copy, PartialEq)]
pub enum Owner {
    /// The app made it and nobody was ever shown it.
    AppMade,
    /// The person chose it.
    Own,
}

/// The first free port at or after `preferred`.
///
/// Free means free BOTH on this computer's own address and on every address. A listener may take
/// a port on one of the two while another program holds it on the other (the system allows it),
/// and whoever holds the narrower one then gets what is sent to `127.0.0.1`: a shared server
/// started beside a copy that is not shared would talk to that copy and take it for itself.
pub fn free_port(preferred: u16) -> Option<u16> {
    (preferred..preferred.saturating_add(20)).find(|port| {
        TcpListener::bind((Ipv4Addr::LOCALHOST, *port)).is_ok()
            && TcpListener::bind((Ipv4Addr::UNSPECIFIED, *port)).is_ok()
    })
}

/// True once the server on `port` serves its login page, which needs no account.
pub fn answers(port: u16) -> bool {
    matches!(http::request(port, "GET", "/login", None, None), Ok(response) if response.status == 200)
}

impl Server {
    /// Call `stop_leftover` first, and choose the port after it: a leftover server holds the port.
    pub fn start(
        res: &Resources,
        paths: &Paths,
        media_root: &Path,
        port: u16,
        owner: Owner,
        shared: bool,
    ) -> io::Result<Server> {
        let log = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(paths.server_log())?;
        // The server starts `ffmpeg` and `ffprobe` by name. In the app they are the app's own and
        // nothing else is looked at, so a person's Homebrew cannot change how the app behaves. A
        // development run without them falls back to where Homebrew and manual installs put ffmpeg.
        let search_path = match &res.tools_dir {
            Some(dir) => format!("{}:/usr/bin:/bin", dir.display()),
            None => "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin".to_string(),
        };
        let mut command = Command::new(&res.node);
        command
            .arg("scripts/start.mjs")
            .current_dir(&res.server_dir)
            .env_clear()
            .env("PATH", search_path)
            .env("NODE_ENV", "production")
            // This computer only: nothing on the network can reach the server. Every address once
            // the person shared it (design decision 6).
            .env("HOST", if shared { "0.0.0.0" } else { "127.0.0.1" })
            .env("PORT", port.to_string())
            .env("MEDIA_ROOT", media_root)
            .env("DB_PATH", paths.data.join("index.db"))
            .env("TRANSCODE_DIR", &paths.cache)
            // Tells the server it runs inside this app, and whether its owner still has the
            // password the app made. It writes that into a backup, so a restore on another server
            // knows that nobody was ever shown that password and asks for one
            // (server/src/lib/server/backup.ts, rule 2).
            .env("MYTVIEW_DESKTOP", "1")
            .env(
                "MYTVIEW_DESKTOP_OWNER",
                match owner {
                    Owner::AppMade => "app",
                    Owner::Own => "own",
                },
            )
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log);
        for key in ["HOME", "TMPDIR", "LANG", "USER"] {
            if let Some(value) = std::env::var_os(key) {
                command.env(key, value);
            }
        }
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }

        let child = command.spawn()?;
        let _ = fs::write(paths.pid_file(), child.id().to_string());
        Ok(Server { child, port })
    }

    /// `Some(description)` once the process has ended by itself.
    pub fn exited(&mut self) -> Option<String> {
        match self.child.try_wait() {
            Ok(Some(status)) => Some(status.to_string()),
            _ => None,
        }
    }

    /// Asks the server and everything it started to stop, and makes sure they have.
    ///
    /// The server does not exit by itself on a stop signal today (see the design document, "Exit on a
    /// stop signal"), so after a short wait the whole group is killed. SQLite's journal makes that
    /// safe for the databases.
    pub fn stop(&mut self, paths: &Paths) {
        let pid = self.child.id();
        signal_group(pid, Signal::Terminate);
        let deadline = Instant::now() + Duration::from_secs(1);
        while Instant::now() < deadline {
            if matches!(self.child.try_wait(), Ok(Some(_))) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        signal_group(pid, Signal::Kill);
        let _ = self.child.wait();
        let _ = fs::remove_file(paths.pid_file());
    }
}

enum Signal {
    Terminate,
    Kill,
}

#[cfg(unix)]
fn signal_group(pid: u32, signal: Signal) {
    let signal = match signal {
        Signal::Terminate => libc::SIGTERM,
        Signal::Kill => libc::SIGKILL,
    };
    if let Ok(pid) = libc::pid_t::try_from(pid) {
        // SAFETY: killpg only sends a signal; a group that no longer exists is an error we ignore.
        unsafe {
            libc::killpg(pid, signal);
        }
    }
}

/// A server left behind by a shell that was killed would keep the port and the databases. The pid
/// file names it; it is stopped only if that process is still one of ours.
#[cfg(unix)]
pub fn stop_leftover(paths: &Paths) {
    let Some(pid) = fs::read_to_string(paths.pid_file())
        .ok()
        .and_then(|text| text.trim().parse::<u32>().ok())
    else {
        return;
    };
    let command = Command::new("/bin/ps")
        .args(["-p", &pid.to_string(), "-o", "command="])
        .output();
    let ours = command
        .map(|out| String::from_utf8_lossy(&out.stdout).contains("scripts/start.mjs"))
        .unwrap_or(false);
    if ours {
        signal_group(pid, Signal::Terminate);
        std::thread::sleep(Duration::from_millis(500));
        signal_group(pid, Signal::Kill);
        std::thread::sleep(Duration::from_millis(200));
    }
    let _ = fs::remove_file(paths.pid_file());
}
