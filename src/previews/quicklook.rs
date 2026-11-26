//! macOS only: previews from QuickLook, the same service Finder uses for
//! its thumbnails.
//!
//! QuickLook handles far more than the built-in decoders: HEIC, camera RAW,
//! video frames, PDFs, Office and iWork documents. It needs a real path
//! (not an open file), so the caller checks that path is inside the share
//! first (see `super::quicklook_path`).
//!
//! QuickLook answers on one of its own threads; we wait for it on ours
//! with a timeout, so a stuck preview never blocks a request forever.

use std::path::Path;
use std::sync::mpsc;
use std::time::Duration;

use block2::RcBlock;
use image::{DynamicImage, RgbaImage};
use objc2::AllocAnyThread;
use objc2_core_foundation::{CGFloat, CGPoint, CGRect, CGSize};
use objc2_core_graphics::{
    CGBitmapContextCreate, CGColorSpace, CGContext, CGImage, CGImageAlphaInfo,
    CGImageByteOrderInfo, kCGColorSpaceSRGB,
};
use objc2_foundation::{NSError, NSString, NSURL};
use objc2_quick_look_thumbnailing::{
    QLThumbnailGenerationRequest, QLThumbnailGenerationRequestRepresentationTypes,
    QLThumbnailGenerator, QLThumbnailRepresentation,
};

/// The longest we wait for QuickLook before giving up (and falling back to
/// the built-in decoders). Big videos and documents can take a few seconds.
const QUICKLOOK_TIMEOUT: Duration = Duration::from_secs(15);

/// Ask QuickLook for a picture of the file at `path`, at most `max_side`
/// pixels wide or tall. The error is a description for the log.
pub fn thumbnail(path: &Path, max_side: u32) -> Result<DynamicImage, String> {
    let path_text = path.to_str().ok_or("path isn't valid text")?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(path_text));
    let size = CGSize::new(max_side as CGFloat, max_side as CGFloat);

    // Only a real thumbnail: never a generic file icon.
    let kind = QLThumbnailGenerationRequestRepresentationTypes::Thumbnail;
    // SAFETY: plain Objective-C object creation with valid arguments.
    let request = unsafe {
        QLThumbnailGenerationRequest::initWithFileAtURL_size_scale_representationTypes(
            QLThumbnailGenerationRequest::alloc(),
            &url,
            size,
            1.0,
            kind,
        )
    };

    let (sender, receiver) = mpsc::sync_channel(1);
    let on_done = RcBlock::new(
        move |representation: *mut QLThumbnailRepresentation, error: *mut NSError| {
            // SAFETY: QuickLook passes either null or a valid object.
            let result = match unsafe { representation.as_ref() } {
                Some(representation) => {
                    // SAFETY: a representation always has a CGImage.
                    let image = unsafe { representation.CGImage() };
                    to_rgba(&image)
                }
                None => Err(match unsafe { error.as_ref() } {
                    Some(error) => {
                        format!("{} (code {})", error.localizedDescription(), error.code())
                    }
                    None => "QuickLook made no thumbnail".to_owned(),
                }),
            };
            let _ = sender.try_send(result); // Nobody listening after a timeout.
        },
    );

    // SAFETY: the request and block stay alive for the call; QuickLook
    // keeps its own references until it calls the block.
    let generator = unsafe { QLThumbnailGenerator::sharedGenerator() };
    unsafe { generator.generateBestRepresentationForRequest_completionHandler(&request, &on_done) };

    match receiver.recv_timeout(QUICKLOOK_TIMEOUT) {
        Ok(result) => result,
        Err(_) => {
            unsafe { generator.cancelRequest(&request) };
            Err("QuickLook timed out".to_owned())
        }
    }
}

/// Copy a Core Graphics image into plain RGBA pixels (sRGB).
fn to_rgba(image: &CGImage) -> Result<DynamicImage, String> {
    let width = CGImage::width(Some(image));
    let height = CGImage::height(Some(image));
    if width == 0 || height == 0 {
        return Err("QuickLook made an empty thumbnail".to_owned());
    }

    let bytes_per_row = width * 4;
    let mut pixels = vec![0u8; bytes_per_row * height];

    // SAFETY: reading a constant exported by Core Graphics.
    let srgb = CGColorSpace::with_name(Some(unsafe { kCGColorSpaceSRGB }))
        .ok_or("no sRGB colour space")?;
    // Bytes in memory: R, G, B, A, with colours premultiplied by alpha.
    let layout = CGImageAlphaInfo::PremultipliedLast.0 | CGImageByteOrderInfo::Order32Big.0;

    {
        // SAFETY: `pixels` is exactly `bytes_per_row * height` bytes and
        // outlives the context, which is dropped at the end of this block.
        let context = unsafe {
            CGBitmapContextCreate(
                pixels.as_mut_ptr().cast(),
                width,
                height,
                8,
                bytes_per_row,
                Some(&srgb),
                layout,
            )
        }
        .ok_or("couldn't create a drawing surface")?;

        let whole = CGRect::new(
            CGPoint::new(0.0, 0.0),
            CGSize::new(width as CGFloat, height as CGFloat),
        );
        CGContext::draw_image(Some(&context), whole, Some(image));
    }

    undo_premultiplied_alpha(&mut pixels);
    RgbaImage::from_raw(width as u32, height as u32, pixels)
        .map(DynamicImage::ImageRgba8)
        .ok_or_else(|| "unexpected pixel layout".to_owned())
}

/// Core Graphics stores colours multiplied by their opacity; plain RGBA
/// (what the encoders expect) doesn't.
fn undo_premultiplied_alpha(pixels: &mut [u8]) {
    for pixel in pixels.as_chunks_mut::<4>().0 {
        let alpha = pixel[3] as u32;
        if alpha == 0 || alpha == 255 {
            continue;
        }
        for channel in &mut pixel[..3] {
            *channel = ((*channel as u32 * 255 + alpha / 2) / alpha).min(255) as u8;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn makes_thumbnails_of_pictures() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("wide.png");
        RgbaImage::from_pixel(800, 400, image::Rgba([10, 200, 30, 255]))
            .save(&path)
            .unwrap();

        let thumbnail = thumbnail(&path, 256).unwrap();
        assert!(thumbnail.width() <= 256 && thumbnail.height() <= 256);
        assert!(thumbnail.width() > thumbnail.height(), "kept proportions");
    }

    #[test]
    fn files_quicklook_cant_read_are_errors() {
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("broken.png");
        std::fs::write(&path, b"not a picture").unwrap();
        assert!(thumbnail(&path, 256).is_err());
    }

    #[test]
    fn premultiplied_colours_are_restored() {
        let mut pixels = [50, 25, 0, 128, 9, 9, 9, 0, 1, 2, 3, 255];
        undo_premultiplied_alpha(&mut pixels);
        assert_eq!(pixels, [100, 50, 0, 128, 9, 9, 9, 0, 1, 2, 3, 255]);
    }
}
