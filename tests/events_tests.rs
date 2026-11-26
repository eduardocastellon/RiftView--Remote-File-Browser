//! Live folder updates over the `/api/events` WebSocket.
//!
//! These run the app on a real local TCP port, since WebSockets can't go
//! through the in-memory test router.

mod common;

use std::net::SocketAddr;
use std::time::Duration;

use axum::http::StatusCode;
use common::{FULL_ACCESS, TestHost};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Long enough for the OS to report a disk change (FSEvents batches them).
const WAIT_FOR_CHANGE: Duration = Duration::from_secs(5);
/// How long to wait before concluding that nothing is coming.
const WAIT_FOR_NOTHING: Duration = Duration::from_millis(1500);

// --- Helpers ----------------------------------------------------------------

/// Serve the test host's device API on a free local port.
async fn serve(host: &TestHost) -> SocketAddr {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = host.app.clone();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    address
}

async fn try_connect(
    address: SocketAddr,
    token: Option<&str>,
) -> Result<Socket, tungstenite::Error> {
    let mut request = format!("ws://{address}/api/events")
        .into_client_request()
        .unwrap();
    if let Some(token) = token {
        let value = format!("Bearer {token}").parse().unwrap();
        request.headers_mut().insert("Authorization", value);
    }
    let (socket, _) = tokio_tungstenite::connect_async(request).await?;
    Ok(socket)
}

async fn connect(address: SocketAddr, token: &str) -> Socket {
    try_connect(address, Some(token)).await.expect("connect")
}

async fn send(socket: &mut Socket, message: Value) {
    socket
        .send(Message::Text(message.to_string().into()))
        .await
        .unwrap();
}

/// Watch these (share ID, path) folders; returns the host's reply.
async fn watch(socket: &mut Socket, folders: &[(&str, &str)]) -> Value {
    let folders: Vec<Value> = folders
        .iter()
        .map(|(share_id, path)| json!({ "share_id": share_id, "path": path }))
        .collect();
    send(socket, json!({ "type": "watch", "folders": folders })).await;
    next_message(socket, WAIT_FOR_CHANGE)
        .await
        .expect("no reply to watch")
}

/// The next JSON message, or `None` if none arrives in time. Pings and
/// pongs are skipped; a close fails the test.
async fn next_message(socket: &mut Socket, wait: Duration) -> Option<Value> {
    let deadline = tokio::time::Instant::now() + wait;
    loop {
        let message = tokio::time::timeout_at(deadline, socket.next())
            .await
            .ok()?;
        match message.expect("socket ended").expect("socket error") {
            Message::Text(text) => return Some(serde_json::from_str(&text).unwrap()),
            Message::Close(frame) => panic!("closed unexpectedly: {frame:?}"),
            _ => continue,
        }
    }
}

/// Wait for a `changed` message about `path`, skipping others (a disk
/// event may arrive separately from RiftView's own announcement).
async fn expect_changed(socket: &mut Socket, share_id: &str, path: &str) {
    let deadline = tokio::time::Instant::now() + WAIT_FOR_CHANGE;
    loop {
        let wait = deadline.saturating_duration_since(tokio::time::Instant::now());
        let message = next_message(socket, wait)
            .await
            .unwrap_or_else(|| panic!("no change reported for {path}"));
        if message["type"] == "changed"
            && message["share_id"] == share_id
            && message["path"] == path
        {
            return;
        }
    }
}

/// The close code the host sends next.
async fn expect_close(socket: &mut Socket) -> u16 {
    let deadline = tokio::time::Instant::now() + WAIT_FOR_CHANGE;
    loop {
        let message = tokio::time::timeout_at(deadline, socket.next())
            .await
            .expect("not closed in time");
        match message {
            Some(Ok(Message::Close(Some(frame)))) => return u16::from(frame.code),
            Some(Ok(_)) => continue,
            other => panic!("expected a close message, got {other:?}"),
        }
    }
}

// --- Connecting -------------------------------------------------------------

#[tokio::test]
async fn connecting_needs_a_logged_in_device() {
    let host = TestHost::new().await;
    let address = serve(&host).await;

    for token in [None, Some("not-a-real-token")] {
        match try_connect(address, token).await {
            Err(tungstenite::Error::Http(response)) => {
                assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
            }
            other => panic!("expected 401, got {:?}", other.map(|_| ())),
        }
    }

    // A plain GET (not a WebSocket) gets a JSON error.
    let (status, body) = host.get_json("/api/events").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");
}

#[tokio::test]
async fn watch_requests_are_checked() {
    let host = TestHost::new().await;
    let address = serve(&host).await;
    let mut socket = connect(address, &host.token).await;

    let reply = watch(&mut socket, &[("shr_nope", "/")]).await;
    assert_eq!(reply["type"], "error", "{reply}");

    let reply = watch(&mut socket, &[(&host.share_id, "/../etc")]).await;
    assert_eq!(reply["type"], "error", "{reply}");

    let too_many: Vec<(&str, String)> = (0..17)
        .map(|n| (host.share_id.as_str(), format!("/f{n}")))
        .collect();
    let too_many: Vec<(&str, &str)> = too_many.iter().map(|(s, p)| (*s, p.as_str())).collect();
    let reply = watch(&mut socket, &too_many).await;
    assert_eq!(reply["type"], "error", "{reply}");

    send(&mut socket, json!({ "type": "dance" })).await;
    let reply = next_message(&mut socket, WAIT_FOR_CHANGE).await.unwrap();
    assert_eq!(reply["type"], "error", "{reply}");

    // Paths come back in standard form; duplicates are merged.
    let reply = watch(
        &mut socket,
        &[
            (&host.share_id, "/Documents/"),
            (&host.share_id, "/Documents"),
        ],
    )
    .await;
    assert_eq!(
        reply,
        json!({ "type": "watching", "folders": [{ "share_id": host.share_id, "path": "/Documents" }] })
    );
}

// --- Changes ----------------------------------------------------------------

#[tokio::test]
async fn changes_made_on_the_host_are_pushed() {
    let host = TestHost::new().await;
    let address = serve(&host).await;
    let mut socket = connect(address, &host.token).await;
    watch(&mut socket, &[(&host.share_id, "/Documents")]).await;

    // Load the listing into the cache first.
    let (_, before) = host.browse("/Documents").await;
    assert!(!common::entry_names(&before).contains(&"new.txt".to_owned()));

    // Someone adds a file in Finder.
    std::fs::write(host.shared_path().join("Documents/new.txt"), b"hi").unwrap();
    expect_changed(&mut socket, &host.share_id, "/Documents").await;

    // The refreshed listing shows it straight away (not a cached copy).
    let (_, after) = host.browse("/Documents").await;
    assert!(common::entry_names(&after).contains(&"new.txt".to_owned()));
}

#[tokio::test]
async fn only_watched_folders_are_reported() {
    let host = TestHost::new().await;
    let address = serve(&host).await;
    let mut socket = connect(address, &host.token).await;
    watch(&mut socket, &[(&host.share_id, "/Documents")]).await;

    std::fs::write(host.shared_path().join("elsewhere.txt"), b"x").unwrap();
    assert_eq!(next_message(&mut socket, WAIT_FOR_NOTHING).await, None);

    // Changing the watch list takes effect.
    watch(&mut socket, &[(&host.share_id, "/")]).await;
    std::fs::write(host.shared_path().join("elsewhere2.txt"), b"x").unwrap();
    expect_changed(&mut socket, &host.share_id, "/").await;
}

#[tokio::test]
async fn one_devices_changes_appear_on_every_device() {
    let host = TestHost::new().await;
    host.make_share_writable().await;
    let address = serve(&host).await;

    let second = host.pair_device("Second Phone", FULL_ACCESS).await;
    let second_token = host.log_in(&second).await.unwrap();

    let mut mine = connect(address, &host.token).await;
    let mut theirs = connect(address, &second_token).await;
    watch(&mut mine, &[(&host.share_id, "/Documents")]).await;
    watch(&mut theirs, &[(&host.share_id, "/Documents")]).await;

    // The first device creates a folder.
    let uri = format!("/api/shares/{}/directories", host.share_id);
    let request = json!({ "path": "/Documents", "name": "Trip" });
    let (status, body) = host.send_json("POST", &uri, Some(request)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");

    expect_changed(&mut theirs, &host.share_id, "/Documents").await;
    expect_changed(&mut mine, &host.share_id, "/Documents").await;
}

#[tokio::test]
async fn deleting_a_watched_folder_tells_its_watchers() {
    let host = TestHost::new().await;
    host.make_share_writable().await;
    let address = serve(&host).await;
    let mut socket = connect(address, &host.token).await;
    watch(&mut socket, &[(&host.share_id, "/Documents/Projects")]).await;

    let id = host.id_of("/Documents", "Projects").await;
    let (status, body) = host
        .send_json("DELETE", &format!("/api/files/{id}"), None)
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");

    expect_changed(&mut socket, &host.share_id, "/Documents/Projects").await;
    let (status, _) = host.browse("/Documents/Projects").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn removing_a_share_tells_its_watchers() {
    let host = TestHost::new().await;
    let address = serve(&host).await;
    let mut socket = connect(address, &host.token).await;
    watch(&mut socket, &[(&host.share_id, "/")]).await;

    let uri = format!("/admin/shares/{}", host.share_id);
    let (status, _) = host.admin_json("DELETE", &uri, None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);

    expect_changed(&mut socket, &host.share_id, "/").await;
    assert!(!host.state.events().watchers().is_watching(&host.share_id));
}

#[tokio::test]
async fn shares_are_watched_on_disk_only_while_needed() {
    let host = TestHost::new().await;
    let address = serve(&host).await;
    let watchers = host.state.events().watchers().clone();
    assert!(!watchers.is_watching(&host.share_id));

    let mut socket = connect(address, &host.token).await;
    watch(&mut socket, &[(&host.share_id, "/Documents")]).await;
    assert!(watchers.is_watching(&host.share_id));

    watch(&mut socket, &[]).await;
    assert!(!watchers.is_watching(&host.share_id));

    watch(&mut socket, &[(&host.share_id, "/")]).await;
    assert!(watchers.is_watching(&host.share_id));
    socket.close(None).await.unwrap();
    drop(socket);

    let deadline = tokio::time::Instant::now() + WAIT_FOR_CHANGE;
    while watchers.is_watching(&host.share_id) {
        assert!(tokio::time::Instant::now() < deadline, "still watching");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
}

// --- Access -----------------------------------------------------------------

#[tokio::test]
async fn revoking_or_logging_out_closes_the_connection() {
    let host = TestHost::new().await;
    let address = serve(&host).await;

    // Logging out.
    let mut socket = connect(address, &host.token).await;
    let (status, _) = host.send_json("DELETE", "/api/auth/session", None).await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    assert_eq!(expect_close(&mut socket).await, 4401);

    // Revoking.
    let token = host.log_in(&host.device).await.unwrap();
    let mut socket = connect(address, &token).await;
    let uri = format!("/admin/devices/{}", host.device.id);
    let (status, _) = host.admin_json("DELETE", &uri, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(expect_close(&mut socket).await, 4401);
}

#[tokio::test]
async fn losing_the_browse_permission_closes_the_connection() {
    let host = TestHost::new().await;
    let address = serve(&host).await;
    let mut socket = connect(address, &host.token).await;

    // Other permission changes keep it open.
    let uri = format!("/admin/devices/{}", host.device.id);
    let (status, _) = host
        .admin_json(
            "PATCH",
            &uri,
            Some(json!({ "permissions": ["browse", "read"] })),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    let reply = watch(&mut socket, &[(&host.share_id, "/")]).await;
    assert_eq!(reply["type"], "watching");

    let (status, _) = host
        .admin_json("PATCH", &uri, Some(json!({ "permissions": ["read"] })))
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(expect_close(&mut socket).await, 4401);
}

#[tokio::test]
async fn a_new_connection_replaces_the_oldest() {
    let host = TestHost::new().await;
    let address = serve(&host).await;

    let mut first = connect(address, &host.token).await;
    let mut second = connect(address, &host.token).await;
    watch(&mut second, &[(&host.share_id, "/")]).await;

    let mut third = connect(address, &host.token).await;
    assert_eq!(expect_close(&mut first).await, 4000);

    // The other two still work.
    for socket in [&mut second, &mut third] {
        let reply = watch(socket, &[(&host.share_id, "/Documents")]).await;
        assert_eq!(reply["type"], "watching");
    }
}
