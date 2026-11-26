//! `GET /api/events`: a WebSocket that tells the device when a folder it's
//! showing has changed, so it can refresh it straight away.
//!
//! The device says which folders it's watching (usually just the one on
//! screen), and the host sends `changed` whenever something in one of them
//! is added, removed, renamed or edited, by anyone: Finder on the host,
//! another device, or this device itself. The message carries no details;
//! the device fetches the listing again, which is always fresh.
//!
//! ```text
//! device → {"type":"watch","folders":[{"share_id":"shr_x","path":"/Photos"}]}
//! host   → {"type":"watching","folders":[{"share_id":"shr_x","path":"/Photos"}]}
//! host   → {"type":"changed","share_id":"shr_x","path":"/Photos"}
//! ```
//!
//! Each `watch` replaces the previous list. Changes are grouped: a burst of
//! changes to one folder (e.g. copying 500 photos into it) becomes one
//! `changed` message every [`GROUP_CHANGES_FOR`].
//!
//! Closing codes: `4000` replaced by a newer connection from the same
//! device; `4401` the session ended (log in again, then reconnect).

use std::collections::{BTreeSet, HashMap};
use std::time::Duration;

use axum::extract::State;
use axum::extract::ws::rejection::WebSocketUpgradeRejection;
use axum::extract::ws::{CloseFrame, Message, WebSocket, WebSocketUpgrade};
use axum::response::Response;
use serde::{Deserialize, Serialize};
use tokio::sync::broadcast::error::RecvError;
use tokio::time::{Instant, MissedTickBehavior, interval, sleep_until};

use crate::auth::devices::Permission;
use crate::auth::extractor::AuthenticatedDevice;
use crate::error::AppError;
use crate::events::Change;
use crate::events::connections::ConnectionTicket;
use crate::events::watcher::WatchGuard;
use crate::filesystem::RelPath;
use crate::state::AppState;

/// How long changes are collected before being sent, so a burst of them
/// becomes one message per folder.
pub const GROUP_CHANGES_FOR: Duration = Duration::from_millis(300);

/// The most folders one connection may watch at once.
const MAX_WATCHED_FOLDERS: usize = 16;

/// Largest message a device may send.
const MAX_MESSAGE_BYTES: usize = 64 * 1024;

/// The host pings this often, to notice connections that silently died
/// (e.g. the phone left Wi-Fi without saying goodbye).
const PING_EVERY: Duration = Duration::from_secs(30);

/// A connection that sends nothing (not even a pong) for this long is
/// closed.
const SILENCE_LIMIT: Duration = Duration::from_secs(90);

/// How often the connection checks the session hasn't expired. Logouts,
/// revocations and permission changes are checked immediately.
const CHECK_SESSION_EVERY: Duration = Duration::from_secs(60);

const CLOSE_REPLACED: u16 = 4000;
const CLOSE_SESSION_ENDED: u16 = 4401;

/// `GET /api/events` (WebSocket). Requires the `browse` permission.
pub async fn connect(
    device: AuthenticatedDevice,
    State(state): State<AppState>,
    upgrade: Result<WebSocketUpgrade, WebSocketUpgradeRejection>,
) -> Result<Response, AppError> {
    device.require(Permission::Browse)?;
    let upgrade = upgrade
        .map_err(|_| AppError::BadRequest("this endpoint needs a WebSocket connection".into()))?;

    Ok(upgrade
        .max_message_size(MAX_MESSAGE_BYTES)
        .on_upgrade(move |socket| async move {
            let max = state.config().max_event_connections_per_device;
            let ticket = state.events().connections().open(&device.id, max);
            tracing::info!(device_id = %device.id, "live updates connected");

            Connection::new(state, device, socket, ticket).run().await;
        }))
}

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/// What a device sends.
#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum DeviceMessage {
    /// Watch exactly these folders from now on (an empty list stops
    /// watching).
    Watch { folders: Vec<FolderRef> },
}

/// What the host sends.
#[derive(Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum HostMessage {
    /// The folders now being watched, with paths in standard form.
    Watching { folders: Vec<FolderRef> },
    /// Fetch this folder's listing again.
    Changed { share_id: String, path: String },
    /// The device's last message was refused; nothing changed.
    Error { message: String },
}

#[derive(Serialize, Deserialize, Clone)]
struct FolderRef {
    share_id: String,
    path: String,
}

// ---------------------------------------------------------------------------
// One open connection
// ---------------------------------------------------------------------------

/// What one connection's loop is waiting on.
enum Wakeup {
    FromDevice(Option<Result<Message, axum::Error>>),
    Change(Result<Change, RecvError>),
    TimeToSend,
    TimeToPing,
    TimeToCheckSession,
    Replaced,
}

/// Why a connection ended.
enum Ending {
    /// The device closed it or the network dropped it.
    Gone,
    /// The host closes it with this code and reason.
    Close(u16, &'static str),
}

struct Connection {
    state: AppState,
    device: AuthenticatedDevice,
    socket: WebSocket,
    ticket: ConnectionTicket,

    /// Share ID → the folders watched in it, plus a guard keeping the
    /// share's disk watcher running.
    watched: HashMap<String, WatchedShare>,

    /// Folders that changed since the last send, as (share ID, path).
    pending: BTreeSet<(String, String)>,
    /// When to send `pending`. `None` while nothing is pending.
    send_at: Option<Instant>,

    last_heard: Instant,
}

struct WatchedShare {
    folders: Vec<RelPath>,
    _guard: WatchGuard,
}

impl Connection {
    fn new(
        state: AppState,
        device: AuthenticatedDevice,
        socket: WebSocket,
        ticket: ConnectionTicket,
    ) -> Self {
        Self {
            state,
            device,
            socket,
            ticket,
            watched: HashMap::new(),
            pending: BTreeSet::new(),
            send_at: None,
            last_heard: Instant::now(),
        }
    }

    async fn run(mut self) {
        let ending = self.serve().await;
        let device_id = self.device.id.clone();

        if let Ending::Close(code, reason) = ending {
            let frame = CloseFrame {
                code,
                reason: reason.into(),
            };
            let _ = self.socket.send(Message::Close(Some(frame))).await;
            tracing::info!(%device_id, code, reason, "live updates closed by the host");
        } else {
            tracing::info!(%device_id, "live updates disconnected");
        }
    }

    async fn serve(&mut self) -> Ending {
        let mut changes = self.state.events().feed().subscribe();

        let mut ping = interval(PING_EVERY);
        ping.set_missed_tick_behavior(MissedTickBehavior::Delay);
        ping.reset(); // Don't ping the moment we connect.
        let mut session_check = interval(CHECK_SESSION_EVERY);
        session_check.set_missed_tick_behavior(MissedTickBehavior::Delay);
        session_check.reset();

        loop {
            let send_at = self.send_at;
            let wakeup = tokio::select! {
                message = self.socket.recv() => Wakeup::FromDevice(message),
                change = changes.recv() => Wakeup::Change(change),
                () = sleep_until_or_never(send_at) => Wakeup::TimeToSend,
                _ = ping.tick() => Wakeup::TimeToPing,
                _ = session_check.tick() => Wakeup::TimeToCheckSession,
                () = self.ticket.replaced() => Wakeup::Replaced,
            };

            let outcome = match wakeup {
                Wakeup::FromDevice(message) => self.on_device_message(message).await,
                Wakeup::Change(change) => self.on_change(change).await,
                Wakeup::TimeToSend => self.send_pending().await,
                Wakeup::TimeToPing => self.ping().await,
                Wakeup::TimeToCheckSession => self.check_session().await,
                Wakeup::Replaced => Err(Ending::Close(
                    CLOSE_REPLACED,
                    "replaced by a newer connection from this device",
                )),
            };
            if let Err(ending) = outcome {
                return ending;
            }
        }
    }

    // --- Device messages -----------------------------------------------------

    async fn on_device_message(
        &mut self,
        message: Option<Result<Message, axum::Error>>,
    ) -> Result<(), Ending> {
        let message = match message {
            Some(Ok(message)) => message,
            None | Some(Err(_)) => return Err(Ending::Gone),
        };
        self.last_heard = Instant::now();

        match message {
            Message::Text(text) => {
                let reply = match serde_json::from_str::<DeviceMessage>(&text) {
                    Ok(DeviceMessage::Watch { folders }) => self.watch(folders).await,
                    Err(_) => HostMessage::Error {
                        message: "expected {\"type\":\"watch\",\"folders\":[…]}".into(),
                    },
                };
                self.send(&reply).await
            }
            Message::Close(_) => Err(Ending::Gone),
            // Pings are answered automatically; pongs and binary messages
            // only count as signs of life.
            _ => Ok(()),
        }
    }

    /// Replace the watched folders, or explain why not (changing nothing).
    async fn watch(&mut self, folders: Vec<FolderRef>) -> HostMessage {
        if folders.len() > MAX_WATCHED_FOLDERS {
            return HostMessage::Error {
                message: format!("you can watch at most {MAX_WATCHED_FOLDERS} folders"),
            };
        }

        let mut by_share: HashMap<String, Vec<RelPath>> = HashMap::new();
        let mut shares = Vec::new();
        for folder in &folders {
            let Ok(path) = RelPath::parse(&folder.path) else {
                return HostMessage::Error {
                    message: format!("invalid path: {}", folder.path),
                };
            };
            let Ok(share) = self.state.share(&folder.share_id).await else {
                return HostMessage::Error {
                    message: format!("no such share: {}", folder.share_id),
                };
            };
            let paths = by_share.entry(share.id.clone()).or_default();
            if paths.is_empty() {
                shares.push(share);
            }
            if !paths.contains(&path) {
                paths.push(path);
            }
        }

        // Start the new watches before dropping the old ones, so a share
        // that stays watched keeps its disk watcher running.
        let watchers = self.state.events().watchers();
        let mut watched = HashMap::new();
        for share in shares {
            let folders = by_share.remove(&share.id).unwrap_or_default();
            let guard = watchers.watch(&share);
            watched.insert(
                share.id.clone(),
                WatchedShare {
                    folders,
                    _guard: guard,
                },
            );
        }
        self.watched = watched;

        // Forget pending changes for folders no longer watched.
        self.pending.retain(|(share_id, path)| {
            self.watched.get(share_id).is_some_and(|share| {
                share
                    .folders
                    .iter()
                    .any(|folder| folder.to_string() == *path)
            })
        });

        HostMessage::Watching {
            folders: self.watched_folder_refs(),
        }
    }

    fn watched_folder_refs(&self) -> Vec<FolderRef> {
        let mut refs: Vec<FolderRef> = self
            .watched
            .iter()
            .flat_map(|(share_id, share)| {
                share.folders.iter().map(|path| FolderRef {
                    share_id: share_id.clone(),
                    path: path.to_string(),
                })
            })
            .collect();
        refs.sort_by(|a, b| (&a.share_id, &a.path).cmp(&(&b.share_id, &b.path)));
        refs
    }

    // --- Changes -------------------------------------------------------------

    async fn on_change(&mut self, change: Result<Change, RecvError>) -> Result<(), Ending> {
        match change {
            Ok(Change::Folder(change)) => {
                if let Some(share) = self.watched.get(&change.share_id) {
                    let affected: Vec<RelPath> = share
                        .folders
                        .iter()
                        .filter(|folder| change.affects(folder))
                        .cloned()
                        .collect();
                    self.mark_changed(&change.share_id, affected);
                }
            }
            Ok(Change::WholeShare { share_id }) => self.mark_share_changed(&share_id),
            Ok(Change::ShareRemoved { share_id }) => {
                self.mark_share_changed(&share_id);
                // Stop watching it; the device will find it gone.
                self.watched.remove(&share_id);
            }
            Ok(Change::AccessChanged { device_id }) if device_id == self.device.id => {
                return self.check_session().await;
            }
            Ok(Change::AccessChanged { .. }) => {}
            // We fell behind and missed some changes: assume they touched
            // every folder we watch.
            Err(RecvError::Lagged(_)) => {
                let share_ids: Vec<String> = self.watched.keys().cloned().collect();
                for share_id in share_ids {
                    self.mark_share_changed(&share_id);
                }
            }
            Err(RecvError::Closed) => return Err(Ending::Gone),
        }
        Ok(())
    }

    fn mark_share_changed(&mut self, share_id: &str) {
        if let Some(share) = self.watched.get(share_id) {
            let folders = share.folders.clone();
            self.mark_changed(share_id, folders);
        }
    }

    /// Queue `folders` to be reported, sending within
    /// [`GROUP_CHANGES_FOR`].
    fn mark_changed(&mut self, share_id: &str, folders: Vec<RelPath>) {
        if folders.is_empty() {
            return;
        }
        for folder in folders {
            self.pending
                .insert((share_id.to_owned(), folder.to_string()));
        }
        // Start the clock at the first change, not the last, so a steady
        // stream of changes still gets reported regularly.
        self.send_at
            .get_or_insert_with(|| Instant::now() + GROUP_CHANGES_FOR);
    }

    async fn send_pending(&mut self) -> Result<(), Ending> {
        self.send_at = None;
        for (share_id, path) in std::mem::take(&mut self.pending) {
            self.send(&HostMessage::Changed { share_id, path }).await?;
        }
        Ok(())
    }

    // --- Keeping the connection healthy ------------------------------------

    async fn ping(&mut self) -> Result<(), Ending> {
        if self.last_heard.elapsed() > SILENCE_LIMIT {
            return Err(Ending::Gone);
        }
        self.socket
            .send(Message::Ping(Default::default()))
            .await
            .map_err(|_| Ending::Gone)
    }

    /// Close the connection unless the device is still logged in, not
    /// revoked, and allowed to browse.
    async fn check_session(&mut self) -> Result<(), Ending> {
        let session_device = self.state.sessions().device_for_token(&self.device.token);
        let still_allowed = session_device.as_deref() == Some(self.device.id.as_str()) && {
            let devices = self.state.devices().read().await;
            devices
                .get_active(&self.device.id)
                .is_some_and(|device| device.permissions.contains(&Permission::Browse))
        };

        if still_allowed {
            Ok(())
        } else {
            Err(Ending::Close(CLOSE_SESSION_ENDED, "session ended"))
        }
    }

    async fn send(&mut self, message: &HostMessage) -> Result<(), Ending> {
        let text = serde_json::to_string(message).unwrap_or_default();
        self.socket
            .send(Message::Text(text.into()))
            .await
            .map_err(|_| Ending::Gone)
    }
}

/// Sleep until `deadline`, or forever if there's none.
async fn sleep_until_or_never(deadline: Option<Instant>) {
    match deadline {
        Some(deadline) => sleep_until(deadline).await,
        None => std::future::pending().await,
    }
}
