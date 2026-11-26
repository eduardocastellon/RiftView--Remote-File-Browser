//! Watching shared folders on disk, so changes made outside RiftView
//! (Finder, other apps, a sync tool) reach connected devices too.
//!
//! A share is watched only while at least one WebSocket is watching a
//! folder in it. The whole share is watched (recursively): on macOS that's
//! one FSEvents stream, which costs the same whatever the share's size.
//!
//! On Linux, recursive watching uses one inotify watch per folder, which
//! can hit the system limit on very large shares (Phase 8 will revisit
//! this). If watching fails, devices still get RiftView's own changes.

use std::collections::HashMap;
use std::path::{Component, Path};
use std::sync::{Arc, Mutex};

use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};

use super::{Change, ChangeFeed, ChangeKind, FolderChange};
use crate::filesystem::roots::Share;
use crate::filesystem::{RelPath, is_internal_name};

/// The shares being watched, with how many WebSockets need each one.
pub struct ShareWatchers {
    feed: ChangeFeed,
    active: Mutex<HashMap<String, ActiveWatch>>,
}

struct ActiveWatch {
    users: usize,
    /// `None` if watching failed (e.g. the disk was unplugged).
    _watcher: Option<RecommendedWatcher>,
}

/// Keeps a share watched while held.
pub struct WatchGuard {
    share_id: String,
    watchers: Arc<ShareWatchers>,
}

impl Drop for WatchGuard {
    fn drop(&mut self) {
        let mut active = self.watchers.active.lock().unwrap();
        if let Some(watch) = active.get_mut(&self.share_id) {
            watch.users -= 1;
            if watch.users == 0 {
                // Dropping the watcher stops it.
                active.remove(&self.share_id);
                tracing::debug!(share_id = %self.share_id, "stopped watching share");
            }
        }
    }
}

impl ShareWatchers {
    pub fn new(feed: ChangeFeed) -> Self {
        Self {
            feed,
            active: Mutex::default(),
        }
    }

    /// Watch `share` until the returned guard is dropped. Starts watching
    /// it if nobody else is.
    pub fn watch(self: &Arc<Self>, share: &Share) -> WatchGuard {
        let mut active = self.active.lock().unwrap();
        let watch = active
            .entry(share.id.clone())
            .or_insert_with(|| ActiveWatch {
                users: 0,
                _watcher: self.start_watching(share),
            });
        watch.users += 1;

        WatchGuard {
            share_id: share.id.clone(),
            watchers: Arc::clone(self),
        }
    }

    /// Is anyone watching this share? (For tests.)
    pub fn is_watching(&self, share_id: &str) -> bool {
        self.active.lock().unwrap().contains_key(share_id)
    }

    fn start_watching(&self, share: &Share) -> Option<RecommendedWatcher> {
        let feed = self.feed.clone();
        let share_id = share.id.clone();
        let root = share.path.clone();

        // Runs on the watcher's own thread for every batch of events.
        let on_event = move |result: notify::Result<notify::Event>| match result {
            Ok(event) => {
                for change in changes_from_event(&share_id, &root, &event) {
                    feed.publish(change);
                }
            }
            Err(error) => {
                tracing::warn!(%share_id, %error, "share watcher error");
                feed.publish(Change::WholeShare {
                    share_id: share_id.clone(),
                });
            }
        };

        let started = notify::recommended_watcher(on_event).and_then(|mut watcher| {
            watcher.watch(&share.path, RecursiveMode::Recursive)?;
            Ok(watcher)
        });
        match started {
            Ok(watcher) => {
                tracing::debug!(share_id = %share.id, "watching share");
                Some(watcher)
            }
            Err(error) => {
                tracing::warn!(share_id = %share.id, %error,
                    "can't watch this share for outside changes; only RiftView's own changes will be pushed");
                None
            }
        }
    }
}

/// Turn one event from the OS into the changes devices care about.
///
/// `root` is the share's real folder; event paths outside it, and
/// RiftView's own temporary files, are ignored.
pub fn changes_from_event(share_id: &str, root: &Path, event: &notify::Event) -> Vec<Change> {
    let whole_share = || Change::WholeShare {
        share_id: share_id.to_owned(),
    };

    // The OS dropped events: we can't tell what changed.
    if event.need_rescan() {
        return vec![whole_share()];
    }

    let kind = match event.kind {
        // Reading a file changes nothing.
        EventKind::Access(_) => return Vec::new(),
        EventKind::Modify(notify::event::ModifyKind::Data(_))
        | EventKind::Modify(notify::event::ModifyKind::Metadata(_)) => ChangeKind::Edited,
        // Created, removed, renamed, or unknown: assume the worst.
        _ => ChangeKind::AddedOrRemoved,
    };

    let mut changes = Vec::new();
    for path in &event.paths {
        let Some(path) = path_in_share(root, path) else {
            continue;
        };
        if path.is_root() {
            // The share's own folder: an edit shows up as events for the
            // items inside it, but if it was removed, renamed or unmounted,
            // everything in it is affected.
            if kind == ChangeKind::AddedOrRemoved {
                changes.push(whole_share());
            }
            continue;
        }
        changes.push(Change::Folder(FolderChange {
            share_id: share_id.to_owned(),
            path,
            kind,
        }));
    }
    changes
}

/// `path` as a path inside the share at `root`, or `None` if it's outside
/// the share, isn't valid UTF-8, or is (or is inside) one of RiftView's
/// temporary files.
fn path_in_share(root: &Path, path: &Path) -> Option<RelPath> {
    let inside = path.strip_prefix(root).ok()?;

    let mut relative = RelPath::root();
    for component in inside.components() {
        let Component::Normal(name) = component else {
            return None;
        };
        let name = name.to_str()?;
        if is_internal_name(name) {
            return None;
        }
        relative = relative.join_name(name).ok()?;
    }
    Some(relative)
}

#[cfg(test)]
mod tests {
    use super::*;
    use notify::event::{CreateKind, DataChange, Flag, ModifyKind, RemoveKind};
    use std::path::PathBuf;

    const ROOT: &str = "/Volumes/Drive/Shared";

    fn event(kind: EventKind, path: &str) -> notify::Event {
        notify::Event::new(kind).add_path(PathBuf::from(path))
    }

    fn folder_changes(changes: &[Change]) -> Vec<(String, ChangeKind)> {
        changes
            .iter()
            .map(|change| match change {
                Change::Folder(folder) => (folder.path.to_string(), folder.kind),
                other => panic!("unexpected {other:?}"),
            })
            .collect()
    }

    fn convert(event: &notify::Event) -> Vec<Change> {
        changes_from_event("shr", Path::new(ROOT), event)
    }

    #[test]
    fn events_become_changes_at_paths_inside_the_share() {
        let created = event(
            EventKind::Create(CreateKind::File),
            "/Volumes/Drive/Shared/Photos/a.jpg",
        );
        assert_eq!(
            folder_changes(&convert(&created)),
            [("/Photos/a.jpg".to_owned(), ChangeKind::AddedOrRemoved)]
        );

        let written = event(
            EventKind::Modify(ModifyKind::Data(DataChange::Content)),
            "/Volumes/Drive/Shared/notes.txt",
        );
        assert_eq!(
            folder_changes(&convert(&written)),
            [("/notes.txt".to_owned(), ChangeKind::Edited)]
        );
    }

    #[test]
    fn reads_temporary_files_and_outside_paths_are_ignored() {
        let read = event(
            EventKind::Access(notify::event::AccessKind::Read),
            "/Volumes/Drive/Shared/a.txt",
        );
        assert!(convert(&read).is_empty());

        let partial_upload = event(
            EventKind::Modify(ModifyKind::Data(DataChange::Any)),
            "/Volumes/Drive/Shared/Photos/.riftview-upload-abc.part",
        );
        assert!(convert(&partial_upload).is_empty());

        let inside_partial_copy = event(
            EventKind::Create(CreateKind::File),
            "/Volumes/Drive/Shared/.riftview-move-job1.part/a.txt",
        );
        assert!(convert(&inside_partial_copy).is_empty());

        let outside = event(
            EventKind::Create(CreateKind::File),
            "/Volumes/Drive/SharedOther/a.txt",
        );
        assert!(convert(&outside).is_empty());
    }

    #[test]
    fn dropped_events_or_a_vanished_share_mean_everything_changed() {
        let rescan = notify::Event::new(EventKind::Other)
            .set_flag(Flag::Rescan)
            .add_path(PathBuf::from(ROOT));
        assert!(matches!(convert(&rescan)[..], [Change::WholeShare { .. }]));

        let root_removed = event(EventKind::Remove(RemoveKind::Folder), ROOT);
        assert!(matches!(
            convert(&root_removed)[..],
            [Change::WholeShare { .. }]
        ));

        // The share folder's own date changing isn't news by itself.
        let root_touched = event(
            EventKind::Modify(ModifyKind::Metadata(notify::event::MetadataKind::WriteTime)),
            ROOT,
        );
        assert!(convert(&root_touched).is_empty());
    }
}
