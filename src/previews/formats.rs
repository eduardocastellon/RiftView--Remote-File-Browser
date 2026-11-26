//! Which files this host can make previews of, judged by file extension.
//!
//! Used for the `"preview": true` hint in folder listings, so clients only
//! ask for previews that are likely to work. It's a hint, not a promise:
//! an MP3 without cover art, or a damaged photo, still gets `415`.
//!
//! When actually making a preview, the file's contents decide (see
//! [`super::decode`]), never its extension.

/// Photos and pictures the built-in (pure Rust + libheif) decoders handle
/// on every platform.
const IMAGE_EXTENSIONS: &[&str] = &[
    "jpg", "jpeg", "jpe", "jfif", // JPEG
    "png", "gif", "webp", "bmp", "tif", "tiff", //
    "heic", "heif", "hif", "avif", // HEIF family (libheif)
];

/// Audio formats whose tags can carry cover art (read with `lofty`).
const AUDIO_EXTENSIONS: &[&str] = &[
    "mp3", "m4a", "m4b", "aac", "flac", "ogg", "oga", "opus", "wv", "ape", "mpc",
];

/// Extra kinds macOS's QuickLook can preview: video frames, documents,
/// camera RAW files and a few design formats.
#[cfg(target_os = "macos")]
const QUICKLOOK_EXTENSIONS: &[&str] = &[
    // Video
    "mov", "mp4", "m4v", "3gp", //
    // Documents
    "pdf", "rtf", "doc", "docx", "xls", "xlsx", "ppt", "pptx", "pages", "numbers", "key",
    // Camera RAW
    "dng", "cr2", "cr3", "nef", "arw", "raf", "orf", "rw2", //
    // Design
    "psd", "svg",
];

#[cfg(not(target_os = "macos"))]
const QUICKLOOK_EXTENSIONS: &[&str] = &[];

/// Can this host probably make a preview of a file with this name?
pub fn can_preview(file_name: &str) -> bool {
    let Some((_, extension)) = file_name.rsplit_once('.') else {
        return false;
    };
    let extension = extension.to_ascii_lowercase();
    let extension = extension.as_str();

    IMAGE_EXTENSIONS.contains(&extension)
        || AUDIO_EXTENSIONS.contains(&extension)
        || QUICKLOOK_EXTENSIONS.contains(&extension)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn judges_by_extension_ignoring_case() {
        assert!(can_preview("IMG_0001.HEIC"));
        assert!(can_preview("beach.jpg"));
        assert!(can_preview("song.mp3"));
        assert!(!can_preview("notes.txt"));
        assert!(!can_preview("archive.zip"));
        assert!(!can_preview("README"));
        assert!(!can_preview(".jpg-but-hidden"));
    }

    #[test]
    fn videos_and_documents_only_on_macos() {
        assert_eq!(can_preview("clip.mov"), cfg!(target_os = "macos"));
        assert_eq!(can_preview("report.pdf"), cfg!(target_os = "macos"));
    }
}
