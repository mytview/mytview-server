//! The local owner: the account the person never has to create or type.
//!
//! The shell is one more signed-in client. It uses only endpoints that any client may use: the
//! sign-up form (the first account becomes the owner), `POST /api/v1/auth/login`,
//! `GET /api/v1/me`, `POST /api/v1/auth/web-code` and `POST /api/v1/me/credentials`. Nothing is
//! trusted because of where a request comes from; see `docs/desktop-server-design.md`, decision 5.
//!
//! Two states of that owner:
//!
//! - **The app's own**, from the first start: called `local`, with a password made here and kept
//!   in the settings file. Nobody is shown it and nobody needs it.
//! - **The person's own**, from "Share on My Network" (`make_own`): the same account under the
//!   name and password they chose, which is what a phone signs in with. From then on no password
//!   is kept here. The shell keeps the token it is signed in with; when that is taken away (the
//!   password was changed on the Account page, the app was removed under Devices) the shell is
//!   NOT signed in, and that is not an error: the window and the browser go to the server's
//!   address and its sign-in page asks, as for any other server.

use std::path::Path;

use crate::config::Settings;
use crate::http;

/// Makes sure the owner exists and, where it can, that the shell holds a working token for it.
pub fn ensure_owner(
    settings: &mut Settings,
    settings_file: &Path,
    port: u16,
) -> Result<(), String> {
    let save = |settings: &Settings| {
        settings
            .save(settings_file)
            .map_err(|e| format!("could not save the settings: {e}"))
    };
    if let Some(token) = settings.token.as_deref() {
        match http::request(port, "GET", "/api/v1/me", Some(token), None) {
            Ok(response) if response.status == 200 => return Ok(()),
            Ok(_) => settings.token = None, // revoked or expired: sign in again below
            Err(e) => return Err(format!("could not reach the server: {e}")),
        }
    }
    // The person's own password is not known here: the sign-in page asks for it.
    if settings.own_password {
        return save(settings);
    }

    // The password is saved BEFORE the account is created. The other order can leave an owner whose
    // password nobody knows, if the shell stops between the two steps.
    let password = match settings.password.clone() {
        Some(password) => password,
        None => {
            let password = random_password()?;
            settings.password = Some(password.clone());
            save(settings)?;
            password
        }
    };

    let token = match login(port, &settings.username, &password)? {
        Some(token) => Some(token),
        None => match sign_up(port, &settings.username, &password)? {
            SignUp::Made => Some(
                login(port, &settings.username, &password)?
                    .ok_or("the new owner account could not sign in")?,
            ),
            SignUp::Closed => None,
        },
    };
    match token {
        Some(token) => settings.token = Some(token),
        // The server has accounts and the password kept here opens none of them: the data came
        // from another server, or the owner's password was replaced there. Either way somebody
        // chose a password, so this is an owner of the person's own, under a name not known here.
        None => {
            settings.own_password = true;
            settings.password = None;
            settings.username = String::new();
        }
    }
    save(settings)
}

/// "Share on My Network", step 1: the owner gets the name and password the person chose. It is
/// the same account, so everything watched stays. The server keeps the sign-in that asks (this
/// shell's token) and signs every other one out, the window's included; a fresh sign-in link
/// puts the window back.
pub fn make_own(
    settings: &mut Settings,
    settings_file: &Path,
    port: u16,
    name: &str,
    password: &str,
) -> Result<(), String> {
    let (Some(token), Some(current)) = (settings.token.clone(), settings.password.clone()) else {
        return Err("MytView Desktop is not signed in to the server on this Mac.".into());
    };
    let body = serde_json::json!({
        "currentPassword": current,
        "username": name,
        "password": password,
    });
    let response = http::post_json(port, "/api/v1/me/credentials", Some(&token), &body)
        .map_err(|e| format!("could not reach the server: {e}"))?;
    if response.status != 200 {
        // The rules for a name and a password are the server's, and so are the words.
        return Err(response.message().unwrap_or_else(|| {
            format!(
                "the server refused the name and password ({})",
                response.status
            )
        }));
    }
    let named = response
        .json()
        .and_then(|v| v.get("user")?.get("username")?.as_str().map(str::to_owned));
    settings.username = named.unwrap_or_else(|| name.trim().to_owned());
    settings.password = None;
    settings.own_password = true;
    settings
        .save(settings_file)
        .map_err(|e| format!("could not save the settings: {e}"))
}

/// A link that signs the browser in as the owner. Single-use and short-lived: made per click.
///
/// `to` is where it lands, one of the pages the server allows for such a link (`/link/web`), "/"
/// for the home page. When the shell holds no sign-in of its own, the plain address of `to`.
pub fn sign_in_url(
    settings: &mut Settings,
    settings_file: &Path,
    port: u16,
    to: &str,
) -> Result<String, String> {
    for attempt in 0..2 {
        let Some(token) = settings.token.clone() else {
            // No sign-in of the shell's own (the top of this file): the address itself. A
            // browser or a window that was signed in before still is; one that was not gets the
            // sign-in page, which comes back to `to` afterwards.
            return Ok(format!("http://127.0.0.1:{port}{to}"));
        };
        let response = http::post_json(
            port,
            "/api/v1/auth/web-code",
            Some(&token),
            &serde_json::json!({}),
        )
        .map_err(|e| format!("could not reach the server: {e}"))?;
        if response.status == 200 {
            let code = response
                .json()
                .and_then(|v| v.get("code").and_then(|c| c.as_str()).map(str::to_owned))
                .ok_or("the server sent no sign-in code")?;
            return Ok(format!(
                "http://127.0.0.1:{port}/link/web?code={code}&to={to}"
            ));
        }
        if response.status == 401 && attempt == 0 {
            settings.token = None;
            ensure_owner(settings, settings_file, port)?;
            continue;
        }
        return Err(format!(
            "the server refused a sign-in link ({})",
            response.status
        ));
    }
    Err("could not make a sign-in link".into())
}

/// `Ok(None)` means the server does not know this name and password.
fn login(port: u16, username: &str, password: &str) -> Result<Option<String>, String> {
    let body = serde_json::json!({ "username": username, "password": password });
    let response = http::post_json(port, "/api/v1/auth/login", None, &body)
        .map_err(|e| format!("could not reach the server: {e}"))?;
    match response.status {
        200 => Ok(response
            .json()
            .and_then(|v| v.get("token").and_then(|t| t.as_str()).map(str::to_owned))),
        401 => Ok(None),
        status => Err(format!("signing in failed ({status})")),
    }
}

enum SignUp {
    /// The account was made: it is the first one, so it is the owner.
    Made,
    /// The server has accounts already and takes no sign-up without an invite.
    Closed,
}

/// The ordinary sign-up form. It succeeds without an invite only while the server has no account at
/// all, which is exactly the first run.
fn sign_up(port: u16, username: &str, password: &str) -> Result<SignUp, String> {
    // Both values are plain ASCII letters and digits, so no escaping is needed in the form body.
    let form = format!("username={username}&password={password}");
    let response = http::request(
        port,
        "POST",
        "/signup",
        None,
        Some(("application/x-www-form-urlencoded", form.as_bytes())),
    )
    .map_err(|e| format!("could not reach the server: {e}"))?;
    match response.status {
        303 => Ok(SignUp::Made),
        403 => Ok(SignUp::Closed),
        status => Err(format!("creating the owner account failed ({status})")),
    }
}

fn random_password() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|e| format!("no random numbers available: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

#[cfg(test)]
mod tests {
    use super::random_password;

    #[test]
    fn passwords_are_long_plain_and_different() {
        let a = random_password().unwrap();
        let b = random_password().unwrap();
        assert_eq!(a.len(), 48);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }
}
