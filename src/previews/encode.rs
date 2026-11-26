//! Shrinking a decoded picture and saving it as the preview file.
//!
//! - Pictures are only ever made smaller, never bigger.
//! - Pictures that actually use transparency become PNG (so a logo keeps
//!   its see-through background); everything else becomes JPEG.
//! - The original's colour profile is copied over when it's an RGB one, so
//!   wide-colour photos (Display P3) keep their colours.

use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::{CompressionType, FilterType, PngEncoder};
use image::{DynamicImage, ExtendedColorType, ImageEncoder};

use super::{Preview, PreviewError, PreviewFormat};

/// JPEG quality (0–100). 80 is visually close to the original at a
/// fraction of the size.
const JPEG_QUALITY: u8 = 80;

/// Shrink `image` so neither side is longer than `max_side`, keeping its
/// proportions. Pictures already small enough are left alone.
pub fn shrink_to_fit(image: DynamicImage, max_side: u32) -> DynamicImage {
    if image.width() <= max_side && image.height() <= max_side {
        return image;
    }
    // `thumbnail` averages each block of source pixels, which is fast and
    // looks good when shrinking by a lot.
    image.thumbnail(max_side, max_side)
}

/// Save `image` as JPEG, or as PNG if it has see-through pixels.
pub fn encode(image: &DynamicImage, icc_profile: Option<Vec<u8>>) -> Result<Preview, PreviewError> {
    let icc_profile = icc_profile.filter(|profile| is_rgb_profile(profile));
    let (width, height) = (image.width(), image.height());
    let mut bytes = Vec::new();

    if uses_transparency(image) {
        let pixels = image.to_rgba8();
        let mut encoder =
            PngEncoder::new_with_quality(&mut bytes, CompressionType::Fast, FilterType::Adaptive);
        if let Some(profile) = icc_profile {
            let _ = encoder.set_icc_profile(profile); // Optional extra; fine without.
        }
        encoder
            .write_image(&pixels, width, height, ExtendedColorType::Rgba8)
            .map_err(|error| PreviewError::Undecodable(error.to_string()))?;
        return Ok(Preview {
            bytes,
            format: PreviewFormat::Png,
        });
    }

    let pixels = image.to_rgb8();
    let mut encoder = JpegEncoder::new_with_quality(&mut bytes, JPEG_QUALITY);
    if let Some(profile) = icc_profile {
        let _ = encoder.set_icc_profile(profile);
    }
    encoder
        .write_image(&pixels, width, height, ExtendedColorType::Rgb8)
        .map_err(|error| PreviewError::Undecodable(error.to_string()))?;
    Ok(Preview {
        bytes,
        format: PreviewFormat::Jpeg,
    })
}

/// Does any pixel have less than full opacity? (Many PNGs have an alpha
/// channel without using it; those are fine as JPEG.)
fn uses_transparency(image: &DynamicImage) -> bool {
    if !image.color().has_alpha() {
        return false;
    }
    image.to_rgba8().pixels().any(|pixel| pixel.0[3] < u8::MAX)
}

/// The preview is always RGB, so only an RGB colour profile may go with it.
/// (A CMYK or greyscale profile would make viewers show wrong colours.)
/// The profile's colour space is the 4 bytes at offset 16 of its header.
fn is_rgb_profile(profile: &[u8]) -> bool {
    profile.get(16..20) == Some(b"RGB ")
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgba, RgbaImage};

    fn picture(width: u32, height: u32, alpha: u8) -> DynamicImage {
        DynamicImage::ImageRgba8(RgbaImage::from_pixel(
            width,
            height,
            Rgba([200, 100, 50, alpha]),
        ))
    }

    #[test]
    fn shrinks_keeping_proportions_but_never_enlarges() {
        let shrunk = shrink_to_fit(picture(4000, 3000, 255), 1024);
        assert_eq!((shrunk.width(), shrunk.height()), (1024, 768));

        let small = shrink_to_fit(picture(300, 200, 255), 1024);
        assert_eq!((small.width(), small.height()), (300, 200));
    }

    #[test]
    fn transparent_pictures_become_png_and_others_jpeg() {
        let opaque = encode(&picture(10, 10, 255), None).unwrap();
        assert_eq!(opaque.format, PreviewFormat::Jpeg);
        assert_eq!(&opaque.bytes[..2], &[0xFF, 0xD8]);

        let see_through = encode(&picture(10, 10, 100), None).unwrap();
        assert_eq!(see_through.format, PreviewFormat::Png);
        assert_eq!(&see_through.bytes[1..4], b"PNG");
    }

    #[test]
    fn only_rgb_colour_profiles_are_kept() {
        let mut profile = vec![0u8; 128];
        profile[16..20].copy_from_slice(b"RGB ");
        assert!(is_rgb_profile(&profile));
        profile[16..20].copy_from_slice(b"CMYK");
        assert!(!is_rgb_profile(&profile));
        assert!(!is_rgb_profile(&[0u8; 4]));
    }
}
