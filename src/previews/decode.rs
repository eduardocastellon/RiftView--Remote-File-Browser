//! The built-in decoders, used on every platform (and on macOS whenever
//! QuickLook can't help).
//!
//! The file's first bytes decide how it's read, never its name:
//!
//! 1. HEIF family (HEIC, AVIF): libheif.
//! 2. JPEG, PNG, GIF, WebP, BMP, TIFF: the `image` crate. EXIF rotation is
//!    applied, so portrait photos come out upright.
//! 3. Audio with embedded cover art: `lofty` finds the picture, then step 2
//!    decodes it.
//! 4. Anything else: [`PreviewError::Unsupported`].
//!
//! Every decoder has limits on image size and memory, so a crafted file
//! (a "decompression bomb") is refused instead of exhausting the host.

use std::fs::File;
use std::io::{BufRead, BufReader, Cursor, Read, Seek, SeekFrom};

use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageFormat, ImageReader, Limits, RgbImage, RgbaImage};
use libheif_rs::{ColorSpace, FileTypeResult, HeifContext, LibHeif, RgbChroma, StreamReader};
use lofty::config::ParseOptions;
use lofty::file::TaggedFileExt;
use lofty::picture::PictureType;
use lofty::probe::Probe;

use super::PreviewError;

/// Largest width or height we'll decode.
const MAX_SIDE_PIXELS: u32 = 32_768;

/// Largest HEIF image (width × height) we'll decode: 200 megapixels.
const MAX_PIXELS: u64 = 200_000_000;

/// Most memory one decode may allocate.
const MAX_DECODE_BYTES: u64 = 1024 * 1024 * 1024;

/// How many bytes from the start of the file we look at to recognise it.
const HEADER_BYTES: usize = 64;

/// Image formats the `image` crate was built with (see Cargo.toml).
const IMAGE_FORMATS: &[ImageFormat] = &[
    ImageFormat::Jpeg,
    ImageFormat::Png,
    ImageFormat::Gif,
    ImageFormat::WebP,
    ImageFormat::Bmp,
    ImageFormat::Tiff,
];

/// A decoded picture, full size, upright.
pub struct Decoded {
    pub image: DynamicImage,
    /// The colour profile embedded in the original (e.g. Display P3 from an
    /// iPhone), if any. Copied into the preview so colours stay right.
    pub icc_profile: Option<Vec<u8>>,
}

/// Decode `file` with the built-in decoders.
pub fn decode(file: &File) -> Result<Decoded, PreviewError> {
    let header = read_header(file)?;

    if is_heif(&header) {
        return decode_heif(file);
    }
    if image_format_of(&header).is_some() {
        let mut reader = BufReader::new(file);
        reader.seek(SeekFrom::Start(0))?;
        return decode_image(reader);
    }
    if let Some(cover_art) = audio_cover_art(file)? {
        return decode_image(Cursor::new(cover_art));
    }
    Err(PreviewError::Unsupported)
}

fn read_header(mut file: &File) -> Result<Vec<u8>, PreviewError> {
    file.seek(SeekFrom::Start(0))?;
    let mut header = Vec::with_capacity(HEADER_BYTES);
    file.take(HEADER_BYTES as u64).read_to_end(&mut header)?;
    Ok(header)
}

// ---------------------------------------------------------------------------
// JPEG, PNG, GIF, WebP, BMP, TIFF
// ---------------------------------------------------------------------------

/// The format of an image the `image` crate can decode, from its first bytes.
fn image_format_of(header: &[u8]) -> Option<ImageFormat> {
    let format = image::guess_format(header).ok()?;
    IMAGE_FORMATS.contains(&format).then_some(format)
}

fn decode_image(reader: impl BufRead + Seek) -> Result<Decoded, PreviewError> {
    let mut reader = ImageReader::new(reader)
        .with_guessed_format()
        .map_err(PreviewError::Io)?;
    match reader.format() {
        Some(format) if IMAGE_FORMATS.contains(&format) => {}
        _ => return Err(PreviewError::Unsupported),
    }
    reader.limits(image_limits());

    let mut decoder = reader.into_decoder().map_err(undecodable)?;
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let icc_profile = decoder.icc_profile().ok().flatten();

    let mut image = DynamicImage::from_decoder(decoder).map_err(undecodable)?;
    image.apply_orientation(orientation);

    Ok(Decoded { image, icc_profile })
}

fn image_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_SIDE_PIXELS);
    limits.max_image_height = Some(MAX_SIDE_PIXELS);
    limits.max_alloc = Some(MAX_DECODE_BYTES);
    limits
}

// ---------------------------------------------------------------------------
// HEIC / HEIF / AVIF (libheif)
// ---------------------------------------------------------------------------

fn is_heif(header: &[u8]) -> bool {
    matches!(
        libheif_rs::check_file_type(header),
        FileTypeResult::Supported | FileTypeResult::Unsupported
    )
}

fn decode_heif(file: &File) -> Result<Decoded, PreviewError> {
    let file_size = file.metadata()?.len();
    let mut reader = BufReader::new(file);
    reader.seek(SeekFrom::Start(0))?;

    let context = HeifContext::read_from_reader(Box::new(StreamReader::new(reader, file_size)))
        .map_err(undecodable)?;

    // Check the size before decoding anything. (libheif's own security
    // limits need version 1.19+, newer than some Linux distributions ship.)
    let handle = context.primary_image_handle().map_err(undecodable)?;
    let (width, height) = (handle.width(), handle.height());
    let too_large = width > MAX_SIDE_PIXELS
        || height > MAX_SIDE_PIXELS
        || width as u64 * height as u64 > MAX_PIXELS;
    if too_large {
        return Err(PreviewError::Undecodable("image is too large".into()));
    }

    let has_alpha = handle.has_alpha_channel();
    let chroma = if has_alpha {
        RgbChroma::Rgba
    } else {
        RgbChroma::Rgb
    };
    // Decoding applies the file's rotation, mirroring and cropping.
    let decoded = LibHeif::new()
        .decode(&handle, ColorSpace::Rgb(chroma), None)
        .map_err(undecodable)?;

    let icc_profile = decoded
        .color_profile_raw()
        .or_else(|| handle.color_profile_raw())
        .map(|profile| profile.data);

    let planes = decoded.planes();
    let plane = planes
        .interleaved
        .ok_or_else(|| PreviewError::Undecodable("no pixel data".into()))?;
    let channels = if has_alpha { 4 } else { 3 };
    let pixels = copy_rows(
        plane.data,
        plane.stride,
        plane.width as usize * channels,
        plane.height as usize,
    );

    let image = if has_alpha {
        RgbaImage::from_raw(plane.width, plane.height, pixels).map(DynamicImage::ImageRgba8)
    } else {
        RgbImage::from_raw(plane.width, plane.height, pixels).map(DynamicImage::ImageRgb8)
    }
    .ok_or_else(|| PreviewError::Undecodable("unexpected pixel layout".into()))?;

    Ok(Decoded { image, icc_profile })
}

/// libheif pads each row of pixels to `stride` bytes; drop the padding.
fn copy_rows(data: &[u8], stride: usize, row_bytes: usize, rows: usize) -> Vec<u8> {
    let mut pixels = Vec::with_capacity(row_bytes * rows);
    for row in data.chunks(stride).take(rows) {
        pixels.extend_from_slice(&row[..row_bytes]);
    }
    pixels
}

// ---------------------------------------------------------------------------
// Audio cover art
// ---------------------------------------------------------------------------

/// The front cover embedded in an audio file's tags (or any picture if
/// there's no front cover). `None` if it isn't an audio file `lofty` knows
/// or it has no pictures.
fn audio_cover_art(file: &File) -> Result<Option<Vec<u8>>, PreviewError> {
    let mut reader = BufReader::new(file);
    reader.seek(SeekFrom::Start(0))?;

    let options = ParseOptions::new()
        .read_properties(false)
        .read_cover_art(true);
    let probe = Probe::new(reader).options(options).guess_file_type()?;
    if probe.file_type().is_none() {
        return Ok(None);
    }
    let Ok(tagged_file) = probe.read() else {
        return Ok(None); // Looked like audio but isn't readable: no preview.
    };

    let pictures: Vec<_> = tagged_file
        .tags()
        .iter()
        .flat_map(|tag| tag.pictures())
        .collect();
    let chosen = pictures
        .iter()
        .find(|picture| picture.pic_type() == PictureType::CoverFront)
        .or_else(|| pictures.first());

    Ok(chosen.map(|picture| picture.data().to_vec()))
}

/// A decoder failed: the file is damaged, too large, or uses a variant we
/// can't read. The details are logged by the caller, not sent to clients.
fn undecodable(error: impl std::fmt::Display) -> PreviewError {
    PreviewError::Undecodable(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{Rgb, Rgba};
    use std::io::Write;

    fn file_with(bytes: &[u8]) -> File {
        let mut file = tempfile::tempfile().unwrap();
        file.write_all(bytes).unwrap();
        file
    }

    fn jpeg(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        RgbImage::from_pixel(width, height, Rgb([200, 30, 30]))
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Jpeg)
            .unwrap();
        bytes
    }

    fn png(width: u32, height: u32) -> Vec<u8> {
        let mut bytes = Vec::new();
        RgbaImage::from_pixel(width, height, Rgba([0, 0, 255, 255]))
            .write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .unwrap();
        bytes
    }

    /// A JPEG with an EXIF block saying "rotate 90° clockwise to view"
    /// (orientation 6), the way phones save portrait photos.
    fn jpeg_rotated_by_exif(width: u32, height: u32) -> Vec<u8> {
        let mut exif = b"Exif\0\0MM\0\x2a\0\0\0\x08".to_vec(); // TIFF header
        exif.extend_from_slice(&[0, 1]); // one entry:
        exif.extend_from_slice(&[0x01, 0x12, 0, 3, 0, 0, 0, 1, 0, 6, 0, 0]); // Orientation = 6
        exif.extend_from_slice(&[0, 0, 0, 0]); // no more entries

        let original = jpeg(width, height);
        let mut bytes = original[..2].to_vec(); // SOI marker
        bytes.extend_from_slice(&[0xFF, 0xE1]); // APP1 (EXIF)
        bytes.extend_from_slice(&((exif.len() + 2) as u16).to_be_bytes());
        bytes.extend_from_slice(&exif);
        bytes.extend_from_slice(&original[2..]);
        bytes
    }

    #[test]
    fn decodes_common_image_formats() {
        let decoded = decode(&file_with(&jpeg(40, 20))).unwrap();
        assert_eq!((decoded.image.width(), decoded.image.height()), (40, 20));

        let decoded = decode(&file_with(&png(7, 9))).unwrap();
        assert_eq!((decoded.image.width(), decoded.image.height()), (7, 9));
    }

    #[test]
    fn applies_exif_rotation() {
        let decoded = decode(&file_with(&jpeg_rotated_by_exif(40, 20))).unwrap();
        assert_eq!((decoded.image.width(), decoded.image.height()), (20, 40));
    }

    #[test]
    fn decodes_heic_with_libheif() {
        use libheif_rs::{Channel, CompressionFormat, Image};

        let library = LibHeif::new();
        let (width, height) = (64, 32);
        let mut picture = Image::new(width, height, ColorSpace::Rgb(RgbChroma::Rgb)).unwrap();
        picture
            .create_plane(Channel::Interleaved, width, height, 8)
            .unwrap();
        let plane = picture.planes_mut().interleaved.unwrap();
        plane.data.fill(120);

        let mut context = HeifContext::new().unwrap();
        let mut encoder = library.encoder_for_format(CompressionFormat::Hevc).unwrap();
        context.encode_image(&picture, &mut encoder, None).unwrap();
        let heic = context.write_to_bytes().unwrap();

        let decoded = decode(&file_with(&heic)).unwrap();
        assert_eq!((decoded.image.width(), decoded.image.height()), (64, 32));
    }

    #[test]
    fn finds_cover_art_in_audio_files() {
        use lofty::config::WriteOptions;
        use lofty::picture::Picture;
        use lofty::tag::{Tag, TagExt, TagType};

        // A few silent MP3 frames (MPEG-1 Layer III, 128 kbit/s, 44.1 kHz).
        let mut frame = vec![0u8; 417];
        frame[..4].copy_from_slice(&[0xFF, 0xFB, 0x90, 0x00]);
        let folder = tempfile::tempdir().unwrap();
        let path = folder.path().join("song.mp3");
        std::fs::write(&path, frame.repeat(4)).unwrap();

        let mut tag = Tag::new(TagType::Id3v2);
        let cover = Picture::unchecked(png(30, 30))
            .pic_type(PictureType::CoverFront)
            .build();
        tag.push_picture(cover);
        tag.save_to_path(&path, WriteOptions::default()).unwrap();

        let decoded = decode(&File::open(&path).unwrap()).unwrap();
        assert_eq!((decoded.image.width(), decoded.image.height()), (30, 30));

        // The same file without cover art has no preview.
        let bare = folder.path().join("bare.mp3");
        std::fs::write(&bare, frame.repeat(4)).unwrap();
        let result = decode(&File::open(&bare).unwrap());
        assert!(matches!(result, Err(PreviewError::Unsupported)));
    }

    #[test]
    fn other_files_are_unsupported() {
        for contents in [&b"just some text"[..], b"", b"PK\x03\x04zipfile"] {
            let result = decode(&file_with(contents));
            assert!(matches!(result, Err(PreviewError::Unsupported)));
        }
    }

    #[test]
    fn damaged_images_are_undecodable() {
        let mut broken = jpeg(40, 20);
        broken.truncate(broken.len() / 3);
        broken.extend_from_slice(&[0xFF; 50]);
        assert!(decode(&file_with(&broken)).is_err());
    }
}
