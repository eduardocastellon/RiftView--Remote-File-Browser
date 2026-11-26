//! Live folder updates: telling connected devices when a folder they're
//! showing has changed, so new, renamed or deleted items appear without a
//! reload.
//!
//! How it fits together:
//!
//! ```text
//!  Finder / other apps ──▶ disk watcher (watcher.rs) ──┐
//!                                                      ├─▶ ChangeFeed ──▶ every open
//!  RiftView's own changes ──▶ AppState::folder_changed ┘   (broadcast)    WebSocket
//!  (uploads, renames, moves, deletes)                                     (api/events.rs)
//! ```
//!
//! Each WebSocket keeps only the changes that touch the folders its device
//! is watching, and sends a short "this folder changed" message. The device
//! then fetches that folder's listing again. The feed also clears the
//! listing cache, so that fetch is always fresh.

pub mod connections;
pub mod watcher;

use std::sync::Arc;

use tokio::sync::broadcast;

use crate::filesystem::RelPath;
use crate::filesystem::listing_cache::ListingCache;

use connections::ConnectionRegistry;
use watcher::ShareWatchers;

/// Changes waiting to be picked up by each WebSocket. A connection that
/// falls this far behind is told that all of its folders changed.
const FEED_CAPACITY: usize = 1024;

/// Something that happened, as seen by every open WebSocket.
#[derive(Debug, Clone)]
pub enum Change {
    /// Something inside a share changed.
    Folder(FolderChange),

    /// Anything in this share may have changed (the disk watcher missed
    /// some events, e.g. after a burst of thousands of changes).
    WholeShare { share_id: String },

    /// The host user removed this share.
    ShareRemoved { share_id: String },

    /// A device was logged out, revoked or had its permissions changed.
    /// Its connections check whether they're still allowed.
    AccessChanged { device_id: String },
}

/// One change inside a share.
#[derive(Debug, Clone)]
pub struct FolderChange {
    pub share_id: String,
    pub path: RelPath,
    pub kind: ChangeKind,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    /// The file or folder at `path` was edited: new contents, size, date
    /// or other details. Only its parent folder's listing shows that.
    Edited,

    /// The file or folder at `path` appeared, disappeared or was renamed.
    /// Its parent folder's listing changed, and anything inside `path` is
    /// gone or has moved.
    AddedOrRemoved,

    /// RiftView changed something in the folder at `path`, or in a folder
    /// inside it.
    InFolder,
}

impl FolderChange {
    /// Does this change alter the listing of `watched`, a folder in the
    /// same share?
    pub fn affects(&self, watched: &RelPath) -> bool {
        let is_parent = self.path.parent().as_ref() == Some(watched);
        match self.kind {
            ChangeKind::Edited => is_parent,
            ChangeKind::AddedOrRemoved => is_parent || watched.is_inside_or_equal(&self.path),
            ChangeKind::InFolder => watched.is_inside_or_equal(&self.path),
        }
    }

    /// The folder whose cached listing (and everything below it) is now
    /// out of date.
    fn outdated_folder(&self) -> RelPath {
        match self.kind {
            ChangeKind::InFolder => self.path.clone(),
            ChangeKind::Edited | ChangeKind::AddedOrRemoved => {
                self.path.parent().unwrap_or_else(RelPath::root)
            }
        }
    }
}

/// Where changes are announced. Cheap to clone; the disk watchers hold a
/// copy.
#[derive(Clone)]
pub struct ChangeFeed {
    sender: broadcast::Sender<Change>,
    listing_cache: Arc<ListingCache>,
}

impl ChangeFeed {
    fn new(listing_cache: Arc<ListingCache>) -> Self {
        let (sender, _) = broadcast::channel(FEED_CAPACITY);
        Self {
            sender,
            listing_cache,
        }
    }

    /// Announce a change to every open WebSocket, after clearing any
    /// cached listing it makes outdated.
    pub fn publish(&self, change: Change) {
        match &change {
            Change::Folder(folder_change) => {
                let folder = folder_change.outdated_folder();
                self.listing_cache.forget(&folder_change.share_id, &folder);
            }
            Change::WholeShare { share_id } | Change::ShareRemoved { share_id } => {
                self.listing_cache.forget_share(share_id);
            }
            Change::AccessChanged { .. } => {}
        }

        // Fails only when no WebSocket is open, which is fine.
        let _ = self.sender.send(change);
    }

    pub fn subscribe(&self) -> broadcast::Receiver<Change> {
        self.sender.subscribe()
    }
}

/// Everything live updates need, kept in [`crate::state::AppState`].
pub struct EventHub {
    feed: ChangeFeed,
    watchers: Arc<ShareWatchers>,
    connections: Arc<ConnectionRegistry>,
}

impl EventHub {
    pub fn new(listing_cache: Arc<ListingCache>) -> Self {
        let feed = ChangeFeed::new(listing_cache);
        Self {
            watchers: Arc::new(ShareWatchers::new(feed.clone())),
            connections: Arc::new(ConnectionRegistry::default()),
            feed,
        }
    }

    pub fn feed(&self) -> &ChangeFeed {
        &self.feed
    }

    pub fn watchers(&self) -> &Arc<ShareWatchers> {
        &self.watchers
    }

    pub fn connections(&self) -> &Arc<ConnectionRegistry> {
        &self.connections
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn path(text: &str) -> RelPath {
        RelPath::parse(text).unwrap()
    }

    fn change(at: &str, kind: ChangeKind) -> FolderChange {
        FolderChange {
            share_id: "shr".into(),
            path: path(at),
            kind,
        }
    }

    #[test]
    fn an_edit_only_affects_the_folder_listing_the_item() {
        let edited = change("/Photos/a.jpg", ChangeKind::Edited);
        assert!(edited.affects(&path("/Photos")));
        assert!(!edited.affects(&path("/")));
        assert!(!edited.affects(&path("/Photos/a.jpg")));
    }

    #[test]
    fn adding_or_removing_also_affects_everything_inside_the_item() {
        let removed = change("/Photos/2024", ChangeKind::AddedOrRemoved);
        assert!(removed.affects(&path("/Photos")), "its parent");
        assert!(removed.affects(&path("/Photos/2024")), "itself");
        assert!(removed.affects(&path("/Photos/2024/June")), "inside it");
        assert!(!removed.affects(&path("/")));
        assert!(!removed.affects(&path("/Photos/2025")));
    }

    #[test]
    fn a_change_in_a_folder_affects_it_and_its_subfolders() {
        let changed = change("/Photos", ChangeKind::InFolder);
        assert!(changed.affects(&path("/Photos")));
        assert!(changed.affects(&path("/Photos/2024")));
        assert!(!changed.affects(&path("/")));
        assert!(!changed.affects(&path("/Photos2")));
    }
}
