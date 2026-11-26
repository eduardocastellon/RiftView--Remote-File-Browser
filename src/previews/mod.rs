//! Small previews of photos, cover art, videos and documents, so devices
//! don't have to download a 40 MB original just to show it on a phone
//! screen (`GET /api/files/{id}/preview?size=1024|2048`).
//!
//! ```text
//!   request ──► cache hit? ──yes──► send it
//!                  │ no
//!                  ▼
//!           wait for a free maker slot (max_concurrent_previews)
//!                  │
//!                  ▼  (blocking thread)
//!   macOS: QuickLook ──fails──┐
//!                             ▼
//!   built-in decoders (image crate, libheif, lofty) ──► shrink ──► JPEG/PNG
//!                                                                    │
//!                                    save in the disk cache ◄────────┘
//! ```
//!
//! - [`formats`]: which file names get the `"preview": true` hint.
//! - [`decode`]: the built-in decoders (every platform).
//! - [`quicklook`]: macOS's QuickLook (more formats: video, PDF, RAW…).
//! - [`encode`]: shrinking and saving as JPEG or PNG.
//! - [`cache`]: finished previews on disk, least recently used removed.

pub mod cache;
pub mod decode;
pub mod encode;
pub mod formats;
#[cfg(target_os = "macos")]
pub mod quicklook;

use std::collections::HashSet;
use std::fs::File;
use std::sync::{Arc, Mutex};

use sha2::{Digest, Sha256};
use tokio::sync::Semaphore;

use crate::filesystem::RelPath;
use crate::filesystem::roots::Share;
use crate::transfers::version::FileVersion;

pub use cache::PreviewCache;
pub use formats::can_preview;

/// Bump when previews would come out differently (new resizing, quality,
/// decoder…), so old cached previews and client copies are replaced.
const PREVIEW_STYLE_VERSION: u32 = 1;

/// How many files whose preview failed we remember, so the same broken or
/// unsupported file isn't decoded again on every request.
const MAX_REMEMBERED_FAILURES: usize = 10_000;

/// The sizes a device can ask for: the longest side, in pixels.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewSize {
    /// 1024 px: cover art in the player, smaller screens.
    Medium,
    /// 2048 px: full screen on a modern phone.
    Large,
}

impl PreviewSize {
    pub const ALL: [PreviewSize; 2] = [Self::Medium, Self::Large];

    pub fn from_pixels(pixels: u32) -> Option<Self> {
        Self::ALL.into_iter().find(|size| size.pixels() == pixels)
    }

    pub fn pixels(self) -> u32 {
        match self {
            Self::Medium => 1024,
            Self::Large => 2048,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PreviewFormat {
    Jpeg,
    Png,
}

impl PreviewFormat {
    pub fn content_type(self) -> &'static str {
        match self {
            Self::Jpeg => "image/jpeg",
            Self::Png => "image/png",
        }
    }

    pub fn extension(self) -> &'static str {
        match self {
            Self::Jpeg => "jpg",
            Self::Png => "png",
        }
    }

    pub fn from_extension(extension: &str) -> Option<Self> {
        match extension {
            "jpg" => Some(Self::Jpeg),
            "png" => Some(Self::Png),
            _ => None,
        }
    }
}

/// A finished preview: an encoded JPEG or PNG.
#[derive(Debug, Clone)]
pub struct Preview {
    pub bytes: Vec<u8>,
    pub format: PreviewFormat,
}

#[derive(Debug, thiserror::Error)]
pub enum PreviewError {
    /// Not a kind of file this host can preview.
    #[error("no preview for this kind of file")]
    Unsupported,

    /// Looked previewable, but decoding failed (damaged, too large, or an
    /// unusual variant). The reason is for the log only.
    #[error("this file couldn't be previewed")]
    Undecodable(String),

    #[error(transparent)]
    Io(#[from] std::io::Error),
}

/// The `ETag` of a file's preview at one size. It changes whenever the
/// file does, so clients can keep previews and revalidate them cheaply
/// with `If-None-Match`.
pub fn etag(version: &FileVersion, size: PreviewSize) -> String {
    let file_tag = version.etag();
    let file_tag = file_tag.trim_matches('"');
    format!("\"{file_tag}-{}-v{PREVIEW_STYLE_VERSION}\"", size.pixels())
}

/// The file a preview is wanted for, already opened inside its share.
pub struct PreviewSource {
    pub share: Share,
    pub path: RelPath,
    pub file: File,
    /// The file's version when it was opened.
    pub version: FileVersion,
}

/// Makes previews and keeps them. One per host, shared by every request.
pub struct PreviewService {
    cache: Arc<PreviewCache>,
    /// Limits how many previews are made at once; extra requests wait.
    makers: Arc<Semaphore>,
    /// Cache keys of files that couldn't be previewed.
    failures: Arc<Mutex<HashSet<String>>>,
}

impl PreviewService {
    pub fn new(cache: PreviewCache, max_at_once: usize) -> Self {
        Self {
            cache: Arc::new(cache),
            makers: Arc::new(Semaphore::new(max_at_once.max(1))),
            failures: Arc::default(),
        }
    }

    pub fn cache(&self) -> &PreviewCache {
        &self.cache
    }

    /// The preview of `source` at `size`: from the cache, or made now.
    pub async fn get(
        &self,
        source: PreviewSource,
        size: PreviewSize,
    ) -> Result<Preview, PreviewError> {
        let key = cache_key(&source, size);

        if let Some(preview) = self.cached(&key).await {
            return Ok(preview);
        }
        if self.failures.lock().unwrap().contains(&key) {
            return Err(PreviewError::Unsupported);
        }

        // Wait for a free slot. If the device gives up meanwhile, this
        // future is dropped and its place in line with it.
        let _slot = Arc::clone(&self.makers)
            .acquire_owned()
            .await
            .expect("the semaphore is never closed");

        // Another request may have made it while we waited.
        if let Some(preview) = self.cached(&key).await {
            return Ok(preview);
        }

        let cache = Arc::clone(&self.cache);
        let failures = Arc::clone(&self.failures);
        tokio::task::spawn_blocking(move || {
            let result = make_preview(&source, size);
            match &result {
                Ok(preview) => {
                    // Only keep it if the file didn't change while we read it.
                    let unchanged = FileVersion::of(&source.file).ok() == Some(source.version);
                    if unchanged {
                        cache.insert(&key, preview);
                    }
                }
                Err(PreviewError::Unsupported) => remember_failure(&failures, key),
                Err(PreviewError::Undecodable(reason)) => {
                    tracing::info!(%reason, "couldn't make a preview");
                    remember_failure(&failures, key);
                }
                Err(PreviewError::Io(_)) => {} // Maybe temporary: try again next time.
            }
            result
        })
        .await
        .map_err(|_| PreviewError::Undecodable("preview maker crashed".into()))?
    }

    async fn cached(&self, key: &str) -> Option<Preview> {
        let cache = Arc::clone(&self.cache);
        let key = key.to_owned();
        tokio::task::spawn_blocking(move || cache.get(&key))
            .await
            .ok()
            .flatten()
    }
}

fn remember_failure(failures: &Mutex<HashSet<String>>, key: String) {
    let mut failures = failures.lock().unwrap();
    if failures.len() >= MAX_REMEMBERED_FAILURES {
        failures.clear(); // Crude, but bounded; they're cheap to rediscover.
    }
    failures.insert(key);
}

/// Unique per share, path, file version, size and preview style.
fn cache_key(source: &PreviewSource, size: PreviewSize) -> String {
    let mut hasher = Sha256::new();
    hasher.update(PREVIEW_STYLE_VERSION.to_le_bytes());
    hasher.update(source.share.id.as_bytes());
    hasher.update([0]);
    hasher.update(source.path.to_string().as_bytes());
    hasher.update([0]);
    hasher.update(source.version.etag().as_bytes());
    hasher.update(size.pixels().to_le_bytes());
    crate::transfers::hashing::to_hex(&hasher.finalize().into())
}

/// Decode, shrink and encode. Runs on a blocking thread.
fn make_preview(source: &PreviewSource, size: PreviewSize) -> Result<Preview, PreviewError> {
    let max_side = size.pixels();

    // QuickLook is only asked about kinds of files we list as previewable;
    // it would otherwise also draw pictures of text files, folders' icons…
    #[cfg(target_os = "macos")]
    if let Some(path) = quicklook_path(source) {
        match quicklook::thumbnail(&path, max_side) {
            // QuickLook's pictures are already sRGB: no profile to copy.
            Ok(image) => return encode::encode(&encode::shrink_to_fit(image, max_side), None),
            Err(reason) => tracing::debug!(%reason, "QuickLook failed; trying built-in decoders"),
        }
    }

    let decoded = decode::decode(&source.file)?;
    let image = encode::shrink_to_fit(decoded.image, max_side);
    encode::encode(&image, decoded.icc_profile)
}

/// The real path of the opened file, for QuickLook, but only if its name is
/// one we list as previewable and it's still inside the share. Taken from the open file itself, so symlinks are
/// already resolved. (Between this check and QuickLook opening the path
/// there's a tiny window in which the file could be swapped; QuickLook
/// only ever reads it.)
#[cfg(target_os = "macos")]
fn quicklook_path(source: &PreviewSource) -> Option<std::path::PathBuf> {
    use crate::filesystem::os::{is_inside, real_path_of};

    if !can_preview(source.path.file_name().unwrap_or("")) {
        return None;
    }
    let path = real_path_of(&source.file).ok()?;
    if is_inside(&path, &source.share.path) {
        Some(path)
    } else {
        tracing::warn!("file is no longer inside its share; not using QuickLook");
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_two_sizes_are_accepted() {
        assert_eq!(PreviewSize::from_pixels(256), None);
        assert_eq!(PreviewSize::from_pixels(1024), Some(PreviewSize::Medium));
        assert_eq!(PreviewSize::from_pixels(2048), Some(PreviewSize::Large));
        assert_eq!(PreviewSize::from_pixels(512), None);
    }

    #[test]
    fn etag_differs_per_size_and_file_version() {
        let mut file = tempfile::tempfile().unwrap();
        let before = FileVersion::of(&file).unwrap();
        let medium = etag(&before, PreviewSize::Medium);
        assert_ne!(medium, etag(&before, PreviewSize::Large));
        assert!(medium.starts_with('"') && medium.ends_with('"'));

        std::io::Write::write_all(&mut file, b"changed").unwrap();
        let after = FileVersion::of(&file).unwrap();
        assert_ne!(medium, etag(&after, PreviewSize::Medium));
    }
}
