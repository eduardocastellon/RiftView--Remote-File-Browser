//! A short-lived cache of folder listings.
//!
//! Without it, every page of a folder means reading and examining every
//! entry in it again: scrolling through a 50,000-file folder 200 entries at
//! a time would read the whole folder 250 times.
//!
//! A cached listing is reused only while all of these hold:
//!
//! 1. it's younger than the time limit (`listing_cache_secs`, 30 s);
//! 2. the folder's [`FolderStamp`] (its modified time and identity) is
//!    unchanged. Adding, removing or renaming anything in a folder changes
//!    its modified time, so changes made in Finder show up on the very
//!    next request. Only a file edited in place (new size or date) can look
//!    stale, and only until the time limit;
//! 3. nothing announced a change in it. RiftView's own uploads, renames,
//!    moves, new folders and deletes clear the affected folders straight
//!    away (some disks, such as exFAT, only update folder times every
//!    2 s), and while any device is watching the share for live updates,
//!    changes seen on disk (including in-place edits) do too. See
//!    [`crate::events`].
//!
//! The cache holds the unsorted list; each request sorts and pages it.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, UNIX_EPOCH};

use cap_std::fs::Dir;

use super::metadata::Entry;
use super::{FsError, RelPath};

/// The most entries kept across all cached folders (roughly 30 MB). When a
/// new listing doesn't fit, the least recently used ones are dropped.
const MAX_CACHED_ENTRIES: usize = 100_000;

/// What a folder looks like from the outside: when it last changed, and
/// which folder on disk it is (so a folder deleted and recreated under the
/// same name doesn't match).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct FolderStamp {
    modified_ns: i128,
    device: u64,
    inode: u64,
}

impl FolderStamp {
    pub fn of(dir: &Dir) -> Result<Self, FsError> {
        let metadata = dir.dir_metadata()?;

        let epoch = cap_std::time::SystemTime::from_std(UNIX_EPOCH);
        let modified_ns = metadata
            .modified()
            .ok()
            .and_then(|modified| modified.duration_since(epoch).ok())
            .map(|elapsed| elapsed.as_nanos() as i128)
            .unwrap_or(0);

        #[cfg(unix)]
        let (device, inode) = {
            use cap_std::fs::MetadataExt;
            (metadata.dev(), metadata.ino())
        };
        #[cfg(not(unix))]
        let (device, inode) = (0, 0);

        Ok(Self {
            modified_ns,
            device,
            inode,
        })
    }
}

/// Folder listings, keyed by share ID and folder path.
pub struct ListingCache {
    time_limit: Duration,
    inner: Mutex<CacheInner>,
}

#[derive(Default)]
struct CacheInner {
    /// (share ID, folder path) → listing.
    listings: HashMap<(String, String), CachedListing>,
    /// Sum of the entry counts of all cached listings.
    entry_count: usize,
    /// Ticks up on every use; finds the least recently used listing.
    clock: u64,
}

struct CachedListing {
    entries: Arc<Vec<Entry>>,
    stamp: FolderStamp,
    cached_at: Instant,
    last_used: u64,
}

impl ListingCache {
    /// A cache whose listings are reused for at most `time_limit`. A zero
    /// time limit turns caching off.
    pub fn new(time_limit: Duration) -> Self {
        Self {
            time_limit,
            inner: Mutex::default(),
        }
    }

    /// The cached entries of a folder, if they're still good for a folder
    /// that currently has this `stamp`.
    pub fn get(
        &self,
        share_id: &str,
        folder: &RelPath,
        stamp: FolderStamp,
    ) -> Option<Arc<Vec<Entry>>> {
        let mut inner = self.inner.lock().unwrap();
        inner.clock += 1;
        let now = inner.clock;
        let key = cache_key(share_id, folder);

        let listing = inner.listings.get_mut(&key)?;
        let still_good = listing.stamp == stamp && listing.cached_at.elapsed() < self.time_limit;
        if !still_good {
            let stale = inner.listings.remove(&key)?;
            inner.entry_count -= stale.entries.len();
            return None;
        }

        listing.last_used = now;
        Some(Arc::clone(&listing.entries))
    }

    /// Remember a folder's entries, read when the folder had this `stamp`.
    pub fn put(
        &self,
        share_id: &str,
        folder: &RelPath,
        stamp: FolderStamp,
        entries: Arc<Vec<Entry>>,
    ) {
        let size = entries.len();
        if self.time_limit.is_zero() || size > MAX_CACHED_ENTRIES {
            return;
        }

        let mut inner = self.inner.lock().unwrap();
        inner.clock += 1;
        let now = inner.clock;
        let key = cache_key(share_id, folder);

        if let Some(replaced) = inner.listings.remove(&key) {
            inner.entry_count -= replaced.entries.len();
        }
        while inner.entry_count + size > MAX_CACHED_ENTRIES {
            inner.remove_least_recently_used();
        }

        inner.entry_count += size;
        let listing = CachedListing {
            entries,
            stamp,
            cached_at: Instant::now(),
            last_used: now,
        };
        inner.listings.insert(key, listing);
    }

    /// Forget a folder and everything cached inside it (its subfolders).
    /// Call after RiftView changes something in `folder`, or renames, moves
    /// or deletes `folder` itself.
    pub fn forget(&self, share_id: &str, folder: &RelPath) {
        let mut inner = self.inner.lock().unwrap();
        let doomed: Vec<(String, String)> = inner
            .listings
            .keys()
            .filter(|(cached_share, cached_path)| {
                cached_share == share_id
                    && RelPath::parse(cached_path)
                        .is_ok_and(|cached| cached.is_inside_or_equal(folder))
            })
            .cloned()
            .collect();

        for key in doomed {
            if let Some(listing) = inner.listings.remove(&key) {
                inner.entry_count -= listing.entries.len();
            }
        }
    }

    /// Forget everything cached for a share (e.g. it's being removed).
    pub fn forget_share(&self, share_id: &str) {
        self.forget(share_id, &RelPath::root());
    }
}

impl CacheInner {
    fn remove_least_recently_used(&mut self) {
        let oldest = self
            .listings
            .iter()
            .min_by_key(|(_, listing)| listing.last_used)
            .map(|(key, _)| key.clone());

        if let Some(key) = oldest
            && let Some(listing) = self.listings.remove(&key)
        {
            self.entry_count -= listing.entries.len();
        }
    }
}

fn cache_key(share_id: &str, folder: &RelPath) -> (String, String) {
    (share_id.to_owned(), folder.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::filesystem::metadata::EntryKind;

    fn stamp(modified_ns: i128) -> FolderStamp {
        FolderStamp {
            modified_ns,
            device: 1,
            inode: 1,
        }
    }

    fn entries(count: usize) -> Arc<Vec<Entry>> {
        let list = (0..count)
            .map(|n| {
                let path = RelPath::parse(&format!("/f{n}")).unwrap();
                Entry::new("shr", &path, EntryKind::File, 1, None)
            })
            .collect();
        Arc::new(list)
    }

    fn path(text: &str) -> RelPath {
        RelPath::parse(text).unwrap()
    }

    #[test]
    fn reused_only_while_the_folder_is_unchanged() {
        let cache = ListingCache::new(Duration::from_secs(30));
        cache.put("shr", &path("/a"), stamp(1), entries(3));

        assert_eq!(cache.get("shr", &path("/a"), stamp(1)).unwrap().len(), 3);
        assert!(
            cache.get("shr", &path("/a"), stamp(2)).is_none(),
            "folder changed"
        );
        assert!(
            cache.get("shr", &path("/a"), stamp(1)).is_none(),
            "stale copy was dropped"
        );
        assert!(
            cache.get("other", &path("/a"), stamp(1)).is_none(),
            "per share"
        );
    }

    #[test]
    fn listings_expire() {
        let cache = ListingCache::new(Duration::from_millis(20));
        cache.put("shr", &path("/a"), stamp(1), entries(1));
        std::thread::sleep(Duration::from_millis(40));
        assert!(cache.get("shr", &path("/a"), stamp(1)).is_none());

        let off = ListingCache::new(Duration::ZERO);
        off.put("shr", &path("/a"), stamp(1), entries(1));
        assert!(
            off.get("shr", &path("/a"), stamp(1)).is_none(),
            "time limit 0 = off"
        );
    }

    #[test]
    fn forgetting_a_folder_includes_its_subfolders() {
        let cache = ListingCache::new(Duration::from_secs(30));
        for folder in ["/", "/a", "/a/b", "/ab"] {
            cache.put("shr", &path(folder), stamp(1), entries(1));
        }

        cache.forget("shr", &path("/a"));
        assert!(cache.get("shr", &path("/a"), stamp(1)).is_none());
        assert!(cache.get("shr", &path("/a/b"), stamp(1)).is_none());
        assert!(
            cache.get("shr", &path("/ab"), stamp(1)).is_some(),
            "/ab isn't inside /a"
        );
        assert!(cache.get("shr", &path("/"), stamp(1)).is_some());

        cache.forget_share("shr");
        assert!(cache.get("shr", &path("/"), stamp(1)).is_none());
    }

    #[test]
    fn total_size_is_capped() {
        let cache = ListingCache::new(Duration::from_secs(30));
        cache.put(
            "shr",
            &path("/old"),
            stamp(1),
            entries(MAX_CACHED_ENTRIES / 2),
        );
        cache.put(
            "shr",
            &path("/recent"),
            stamp(1),
            entries(MAX_CACHED_ENTRIES / 2),
        );
        cache.get("shr", &path("/old"), stamp(1)); // Now /recent is least recently used.

        cache.put("shr", &path("/new"), stamp(1), entries(10));
        assert!(cache.get("shr", &path("/old"), stamp(1)).is_some());
        assert!(
            cache.get("shr", &path("/recent"), stamp(1)).is_none(),
            "evicted"
        );
        assert!(cache.get("shr", &path("/new"), stamp(1)).is_some());

        cache.put(
            "shr",
            &path("/huge"),
            stamp(1),
            entries(MAX_CACHED_ENTRIES + 1),
        );
        assert!(
            cache.get("shr", &path("/huge"), stamp(1)).is_none(),
            "too big to cache"
        );
    }
}
