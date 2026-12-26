//! A very small HTTP client for talking to our own server on 127.0.0.1.
//!
//! It speaks HTTP/1.0 with `Connection: close`, so the server answers without chunked encoding and
//! the body is simply everything up to the end of the stream. That is all the shell needs (a form
//! post, three JSON calls and a readiness probe), and it keeps an HTTP library out of the binary.
//! Do not use it for anything that is not the local server.

use std::io::{self, Read, Write};
use std::net::{Ipv4Addr, SocketAddrV4, TcpStream};
use std::time::Duration;

pub struct Response {
    pub status: u16,
    pub body: Vec<u8>,
}

impl Response {
    pub fn json(&self) -> Option<serde_json::Value> {
        serde_json::from_slice(&self.body).ok()
    }

    /// What the server said was wrong, when it said so in words.
    pub fn message(&self) -> Option<String> {
        self.json()?.get("message")?.as_str().map(str::to_owned)
    }
}

/// The name the server shows for this client under Devices (`X-Client-Name`, contract §sessions).
const CLIENT_NAME: &str = "MytView for Mac";

pub fn request(
    port: u16,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<(&str, &[u8])>,
) -> io::Result<Response> {
    // HTML is preferred on purpose: with `Accept: */*` SvelteKit treats a form post as a scripted
    // one and answers 200 with a JSON envelope where a browser would get the real 303.
    send(
        port,
        method,
        path,
        bearer,
        body,
        "text/html, application/json;q=0.9",
    )
}

fn send(
    port: u16,
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Option<(&str, &[u8])>,
    accept: &str,
) -> io::Result<Response> {
    let addr = SocketAddrV4::new(Ipv4Addr::LOCALHOST, port);
    let mut stream = TcpStream::connect_timeout(&addr.into(), Duration::from_secs(2))?;
    stream.set_read_timeout(Some(Duration::from_secs(10)))?;
    stream.set_write_timeout(Some(Duration::from_secs(5)))?;

    let mut head = format!(
        "{method} {path} HTTP/1.0\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\
     Accept: {accept}\r\n\
     X-Client-Name: {CLIENT_NAME}\r\nUser-Agent: mytview-desktop/{}\r\n",
        env!("CARGO_PKG_VERSION")
    );
    if let Some(token) = bearer {
        head.push_str(&format!("Authorization: Bearer {token}\r\n"));
    }
    if let Some((content_type, bytes)) = body {
        head.push_str(&format!(
            "Content-Type: {content_type}\r\nContent-Length: {}\r\n",
            bytes.len()
        ));
    }
    head.push_str("\r\n");

    stream.write_all(head.as_bytes())?;
    if let Some((_, bytes)) = body {
        stream.write_all(bytes)?;
    }
    stream.flush()?;

    let mut raw = Vec::new();
    stream.read_to_end(&mut raw)?;
    parse(&raw).ok_or_else(|| io::Error::new(io::ErrorKind::InvalidData, "not an HTTP response"))
}

fn parse(raw: &[u8]) -> Option<Response> {
    let split = raw.windows(4).position(|w| w == b"\r\n\r\n")?;
    let head = std::str::from_utf8(&raw[..split]).ok()?;
    // "HTTP/1.1 200 OK"
    let status = head
        .lines()
        .next()?
        .split_whitespace()
        .nth(1)?
        .parse()
        .ok()?;
    Some(Response {
        status,
        body: raw[split + 4..].to_vec(),
    })
}

pub fn post_json(
    port: u16,
    path: &str,
    bearer: Option<&str>,
    value: &serde_json::Value,
) -> io::Result<Response> {
    let bytes = serde_json::to_vec(value).unwrap_or_default();
    // JSON is asked for, so that a refusal comes back as `{ "message": … }` and not as a page.
    send(
        port,
        "POST",
        path,
        bearer,
        Some(("application/json", &bytes)),
        "application/json",
    )
}

#[cfg(test)]
mod tests {
    use super::parse;

    #[test]
    fn parses_status_and_body() {
        let r = parse(b"HTTP/1.1 303 See Other\r\nLocation: /\r\n\r\n").unwrap();
        assert_eq!(r.status, 303);
        assert!(r.body.is_empty());

        let r =
            parse(b"HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n{\"code\":\"abc\"}")
                .unwrap();
        assert_eq!(r.status, 200);
        assert_eq!(r.json().unwrap()["code"], "abc");
    }

    #[test]
    fn rejects_garbage() {
        assert!(parse(b"").is_none());
        assert!(parse(b"hello").is_none());
        assert!(parse(b"HTTP/1.1 abc\r\n\r\n").is_none());
    }
}
