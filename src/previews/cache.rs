//! Finished previews, kept on disk in the data folder (`previews/`).
//!
//! Each preview is one file named after its cache key (a hash of the share,
//! path, file version and size), e.g. `3fa9….jpg`. Because the key includes
//! the file's version, editing a file simply makes new keys; the old
//! previews are never used again and age out.
//!
//! The folder is capped at `preview_cache_bytes`. When it's over, the least
//! recently used previews are deleted until it's at 90% of the cap, so
//! clean-ups don't happen on every new preview.
//!
//! Which preview was used when is tracked in memory. After a restart, the
//! files' modification times stand in for it.
//!
//! All methods do blocking file I/O: call them from a blocking thread.

use std::collections::HashMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::SystemTime;

use super::{Preview, PreviewFormat};

/// After a clean-up, the cache is at most this fraction of its cap.
const CLEAN_UP_TO_FRACTION: f64 = 0.9;

pub struct PreviewCache {
    folder: PathBuf,
    max_bytes: u64,
    index: Mutex<Index>,
}

#[derive(Default)]
struct Index {
    entries: HashMap<String, CachedPreview>,
    total_bytes: u64,
    /// Ticks up on every use; a bigger number means more recently used.
    clock: u64,
}

struct CachedPreview {
    format: PreviewFormat,
    bytes: u64,
    last_used: u64,
}

impl PreviewCache {
    /// Open (or create) the cache folder and take stock of what's in it.
    /// Leftover half-written files from a crash are deleted.
    pub fn open(folder: PathBuf, max_bytes: u64) -> io::Result<Self> {
        fs::create_dir_all(&folder)?;

        let mut found = Vec::new();
        for item in fs::read_dir(&folder)? {
            let item = item?;
            let path = item.path();
            let metadata = item.metadata()?;
            if !metadata.is_file() {
                continue;
            }
            match parse_file_name(&path) {
                Some((key, format)) => {
                    let modified = metadata.modified().unwrap_or(SystemTime::UNIX_EPOCH);
                    found.push((modified, key, format, metadata.len()));
                }
                None => {
                    let _ = fs::remove_file(&path); // Half-written or unknown.
                }
            }
        }

        // Oldest first, so the newest files get the biggest "last used".
        found.sort_by_key(|(modified, ..)| *modified);
        let mut index = Index::default();
        for (_, key, format, bytes) in found {
            index.clock += 1;
            index.total_bytes += bytes;
            let entry = CachedPreview {
                format,
                bytes,
                last_used: index.clock,
            };
            index.entries.insert(key, entry);
        }

        let cache = Self {
            folder,
            max_bytes,
            index: Mutex::new(index),
        };
        cache.clean_up_if_full();
        Ok(cache)
    }

    /// The cached preview with this key, if there is one.
    pub fn get(&self, key: &str) -> Option<Preview> {
        let format = {
            let mut index = self.index.lock().unwrap();
            index.clock += 1;
            let now = index.clock;
            let entry = index.entries.get_mut(key)?;
            entry.last_used = now;
            entry.format
        };

        match fs::read(self.file_path(key, format)) {
            Ok(bytes) => Some(Preview { bytes, format }),
            Err(_) => {
                // Deleted behind our back: forget it.
                self.forget(key);
                None
            }
        }
    }

    /// Save a preview. Failing to save (e.g. the disk is full) is logged
    /// and otherwise ignored: the preview is still sent, just not kept.
    pub fn insert(&self, key: &str, preview: &Preview) {
        if let Err(error) = self.write_file(key, preview) {
            tracing::warn!(%error, "couldn't save a preview to the cache");
            return;
        }

        {
            let mut index = self.index.lock().unwrap();
            index.clock += 1;
            let entry = CachedPreview {
                format: preview.format,
                bytes: preview.bytes.len() as u64,
                last_used: index.clock,
            };
            index.total_bytes += entry.bytes;
            if let Some(replaced) = index.entries.insert(key.to_owned(), entry) {
                index.total_bytes -= replaced.bytes;
                if replaced.format != preview.format {
                    let _ = fs::remove_file(self.file_path(key, replaced.format));
                }
            }
        }
        self.clean_up_if_full();
    }

    /// Total size of the cached previews, in bytes.
    pub fn total_bytes(&self) -> u64 {
        self.index.lock().unwrap().total_bytes
    }

    /// Write to a temporary name first, then rename, so a crash never
    /// leaves a half-written preview under a real name.
    fn write_file(&self, key: &str, preview: &Preview) -> io::Result<()> {
        let final_path = self.file_path(key, preview.format);
        let temporary_path = self
            .folder
            .join(format!("{key}.{}.tmp", uuid::Uuid::new_v4().simple()));
        fs::write(&temporary_path, &preview.bytes)?;
        fs::rename(&temporary_path, &final_path).inspect_err(|_| {
            let _ = fs::remove_file(&temporary_path);
        })
    }

    fn forget(&self, key: &str) {
        let mut index = self.index.lock().unwrap();
        if let Some(entry) = index.entries.remove(key) {
            index.total_bytes -= entry.bytes;
        }
    }

    /// Delete the least recently used previews while over the cap.
    fn clean_up_if_full(&self) {
        let mut index = self.index.lock().unwrap();
        if index.total_bytes <= self.max_bytes {
            return;
        }

        let target = (self.max_bytes as f64 * CLEAN_UP_TO_FRACTION) as u64;
        let mut oldest_first: Vec<_> = index
            .entries
            .iter()
            .map(|(key, entry)| (entry.last_used, key.clone()))
            .collect();
        oldest_first.sort_unstable();

        for (_, key) in oldest_first {
            if index.total_bytes <= target {
                break;
            }
            if let Some(entry) = index.entries.remove(&key) {
                index.total_bytes -= entry.bytes;
                let _ = fs::remove_file(self.file_path(&key, entry.format));
            }
        }
    }

    fn file_path(&self, key: &str, format: PreviewFormat) -> PathBuf {
        self.folder.join(format!("{key}.{}", format.extension()))
    }
}

/// `3fa9….jpg` → (`3fa9…`, JPEG). Anything else (temporary files, stray
/// files) → `None`.
fn parse_file_name(path: &Path) -> Option<(String, PreviewFormat)> {
    let name = path.file_name()?.to_str()?;
    let (key, extension) = name.split_once('.')?;
    let format = PreviewFormat::from_extension(extension)?;
    let is_key = !key.is_empty() && key.chars().all(|c| c.is_ascii_hexdigit());
    is_key.then(|| (key.to_owned(), format))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn preview(size: usize) -> Preview {
        Preview {
            bytes: vec![7; size],
            format: PreviewFormat::Jpeg,
        }
    }

    #[test]
    fn keeps_previews_across_restarts() {
        let folder = tempfile::tempdir().unwrap();
        let cache = PreviewCache::open(folder.path().to_path_buf(), 1_000).unwrap();
        cache.insert("aa", &preview(10));
        assert_eq!(cache.get("aa").unwrap().bytes.len(), 10);
        assert!(cache.get("bb").is_none());

        let reopened = PreviewCache::open(folder.path().to_path_buf(), 1_000).unwrap();
        assert_eq!(reopened.get("aa").unwrap().bytes.len(), 10);
        assert_eq!(reopened.total_bytes(), 10);
    }

    #[test]
    fn removes_least_recently_used_when_full() {
        let folder = tempfile::tempdir().unwrap();
        let cache = PreviewCache::open(folder.path().to_path_buf(), 100).unwrap();
        cache.insert("a1", &preview(40));
        cache.insert("b2", &preview(40));
        cache.get("a1"); // Now b2 is the least recently used.
        cache.insert("c3", &preview(40)); // 120 > 100: clean up to ≤ 90.

        assert!(cache.get("a1").is_some());
        assert!(cache.get("b2").is_none());
        assert!(cache.get("c3").is_some());
        assert_eq!(cache.total_bytes(), 80);
        assert!(!folder.path().join("b2.jpg").exists());
    }

    #[test]
    fn deletes_leftover_temporary_files() {
        let folder = tempfile::tempdir().unwrap();
        fs::write(folder.path().join("aa.1234.tmp"), b"half").unwrap();
        fs::write(folder.path().join("aa.jpg"), b"whole").unwrap();

        let cache = PreviewCache::open(folder.path().to_path_buf(), 1_000).unwrap();
        assert!(!folder.path().join("aa.1234.tmp").exists());
        assert_eq!(cache.get("aa").unwrap().bytes, b"whole");
    }
}
