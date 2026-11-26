//! Previews: `GET /api/files/{id}/preview?size=1024|2048` and the
//! `"preview": true` hint in folder listings.

mod common;

use axum::body::Body;
use axum::http::{Request, StatusCode, header};
use common::{TestHost, body_bytes};
use image::{ImageFormat, Rgb, RgbImage, Rgba, RgbaImage};
use riftview_api::config::Config;
use std::io::Cursor;
use std::path::Path;

fn save_jpeg(path: &Path, width: u32, height: u32, red: u8) {
    RgbImage::from_pixel(width, height, Rgb([red, 90, 40]))
        .save_with_format(path, ImageFormat::Jpeg)
        .unwrap();
}

fn save_transparent_png(path: &Path, width: u32, height: u32) {
    RgbaImage::from_pixel(width, height, Rgba([0, 120, 255, 100]))
        .save_with_format(path, ImageFormat::Png)
        .unwrap();
}

/// GET the preview, optionally with `If-None-Match`.
async fn get_preview(
    host: &TestHost,
    file_id: &str,
    size: &str,
    if_none_match: Option<&str>,
) -> axum::http::Response<Body> {
    let mut request = Request::get(format!("/api/files/{file_id}/preview?size={size}"))
        .header("authorization", format!("Bearer {}", host.token));
    if let Some(etag) = if_none_match {
        request = request.header(header::IF_NONE_MATCH, etag);
    }
    host.send(request.body(Body::empty()).unwrap()).await
}

fn header_of(response: &axum::http::Response<Body>, name: header::HeaderName) -> String {
    response.headers()[name].to_str().unwrap().to_owned()
}

/// Width and height of an encoded preview.
fn dimensions(bytes: &[u8]) -> (u32, u32) {
    let image = image::ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .unwrap()
        .decode()
        .unwrap();
    (image.width(), image.height())
}

fn cached_preview_files(host: &TestHost) -> usize {
    std::fs::read_dir(host.data_dir.path().join("previews"))
        .unwrap()
        .count()
}

#[tokio::test]
async fn listings_say_which_files_have_previews() {
    let host = TestHost::new().await;
    save_jpeg(&host.shared_path().join("beach.jpg"), 20, 10, 200);

    let (status, listing) = host.browse("/").await;
    assert_eq!(status, StatusCode::OK);
    // The sample files include report.pdf, which only macOS (QuickLook) previews.
    let mut previewable = vec!["beach.jpg"];
    if cfg!(target_os = "macos") {
        previewable.push("report.pdf");
    }
    for entry in listing["entries"].as_array().unwrap() {
        let expected = previewable.contains(&entry["name"].as_str().unwrap());
        assert_eq!(entry["preview"] == true, expected, "{entry}");
        if !expected {
            assert!(
                entry.get("preview").is_none(),
                "left out when false: {entry}"
            );
        }
    }
}

#[tokio::test]
async fn photos_are_shrunk_to_the_requested_size() {
    let host = TestHost::new().await;
    save_jpeg(&host.shared_path().join("wide.jpg"), 3000, 1500, 200);
    let file_id = host.id_of("/", "wide.jpg").await;

    for (size, expected) in [("1024", (1024, 512)), ("2048", (2048, 1024))] {
        let response = get_preview(&host, &file_id, size, None).await;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(header_of(&response, header::CONTENT_TYPE), "image/jpeg");
        assert_eq!(
            header_of(&response, header::CACHE_CONTROL),
            "private, no-cache"
        );
        assert!(header_of(&response, header::ETAG).starts_with('"'));

        let bytes = body_bytes(response).await;
        assert_eq!(dimensions(&bytes), expected, "size {size}");
    }
}

#[tokio::test]
async fn small_pictures_are_never_enlarged() {
    let host = TestHost::new().await;
    save_jpeg(&host.shared_path().join("tiny.jpg"), 100, 50, 10);
    let file_id = host.id_of("/", "tiny.jpg").await;

    let response = get_preview(&host, &file_id, "2048", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(dimensions(&body_bytes(response).await), (100, 50));
}

#[tokio::test]
async fn transparent_pictures_come_back_as_png() {
    let host = TestHost::new().await;
    save_transparent_png(&host.shared_path().join("logo.png"), 1600, 1600);
    let file_id = host.id_of("/", "logo.png").await;

    let response = get_preview(&host, &file_id, "1024", None).await;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(header_of(&response, header::CONTENT_TYPE), "image/png");

    let bytes = body_bytes(response).await;
    let image = image::load_from_memory(&bytes).unwrap().to_rgba8();
    assert!(image.width() <= 1024 && image.height() <= 1024);
    assert!(
        image.pixels().any(|pixel| pixel.0[3] < 255),
        "kept transparency"
    );
}

#[tokio::test]
async fn unchanged_previews_answer_304() {
    let host = TestHost::new().await;
    let path = host.shared_path().join("photo.jpg");
    save_jpeg(&path, 800, 600, 50);
    let file_id = host.id_of("/", "photo.jpg").await;

    let first = get_preview(&host, &file_id, "1024", None).await;
    let etag = header_of(&first, header::ETAG);

    let again = get_preview(&host, &file_id, "1024", Some(&etag)).await;
    assert_eq!(again.status(), StatusCode::NOT_MODIFIED);
    assert_eq!(header_of(&again, header::ETAG), etag);
    assert!(body_bytes(again).await.is_empty());

    // Another size is a different preview.
    let other_size = get_preview(&host, &file_id, "2048", Some(&etag)).await;
    assert_eq!(other_size.status(), StatusCode::OK);

    // Once the photo is edited, the old ETag no longer matches.
    save_jpeg(&path, 1500, 2000, 250);
    let edited = get_preview(&host, &file_id, "1024", Some(&etag)).await;
    assert_eq!(edited.status(), StatusCode::OK);
    assert_ne!(header_of(&edited, header::ETAG), etag);
    assert_eq!(dimensions(&body_bytes(edited).await), (768, 1024));
}

#[tokio::test]
async fn previews_are_kept_on_disk() {
    let host = TestHost::new().await;
    save_jpeg(&host.shared_path().join("photo.jpg"), 800, 600, 50);
    let file_id = host.id_of("/", "photo.jpg").await;

    let first = body_bytes(get_preview(&host, &file_id, "1024", None).await).await;
    assert_eq!(cached_preview_files(&host), 1);

    let second = body_bytes(get_preview(&host, &file_id, "1024", None).await).await;
    assert_eq!(first, second);
    assert_eq!(cached_preview_files(&host), 1, "served from the cache");
}

#[tokio::test]
async fn the_cache_respects_its_size_limit() {
    let host = TestHost::with_config(Config {
        auth_rate_limit_per_minute: 1000,
        preview_cache_bytes: 1, // Too small to keep anything.
        ..Config::default()
    })
    .await;
    save_jpeg(&host.shared_path().join("photo.jpg"), 800, 600, 50);
    let file_id = host.id_of("/", "photo.jpg").await;

    let response = get_preview(&host, &file_id, "1024", None).await;
    assert_eq!(response.status(), StatusCode::OK, "still sent");
    assert_eq!(cached_preview_files(&host), 0, "but not kept");
}

#[tokio::test]
async fn preview_requests_are_checked() {
    let host = TestHost::new().await;
    save_jpeg(&host.shared_path().join("photo.jpg"), 80, 60, 50);
    let photo = host.id_of("/", "photo.jpg").await;
    let notes = host.id_of("/Documents", "notes.txt").await;
    let folder = host.id_of("/", "Documents").await;

    let check = async |file_id: &str, size: &str| {
        host.get_json(&format!("/api/files/{file_id}/preview?size={size}"))
            .await
    };

    for size in ["256", "512", "4096", "big"] {
        let (status, _) = check(&photo, size).await;
        assert_eq!(status, StatusCode::BAD_REQUEST, "size {size}");
    }
    let (status, body) = check(&photo, "512").await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(body["error"]["message"], "size must be 1024 or 2048");

    let (status, _) = host.get_json(&format!("/api/files/{photo}/preview")).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "size is required");

    let (status, body) = check(&notes, "1024").await;
    assert_eq!(status, StatusCode::UNSUPPORTED_MEDIA_TYPE);
    assert_eq!(body["error"]["code"], "unsupported_media_type");

    let (status, _) = check(&folder, "1024").await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "folders have no preview");

    let (status, _) = check("garbage", "1024").await;
    assert_eq!(status, StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn damaged_photos_get_415() {
    let host = TestHost::new().await;
    std::fs::write(
        host.shared_path().join("broken.jpg"),
        b"\xFF\xD8\xFF garbage",
    )
    .unwrap();
    let file_id = host.id_of("/", "broken.jpg").await;

    for _ in 0..2 {
        // The second time comes from the remembered failure.
        let response = get_preview(&host, &file_id, "1024", None).await;
        assert_eq!(response.status(), StatusCode::UNSUPPORTED_MEDIA_TYPE);
    }
}

#[tokio::test]
async fn previews_need_the_read_permission() {
    let host = TestHost::new().await;
    save_jpeg(&host.shared_path().join("photo.jpg"), 80, 60, 50);
    let file_id = host.id_of("/", "photo.jpg").await;

    let browser = host.pair_device("Browser", &["browse"]).await;
    let token = host.log_in(&browser).await.unwrap();
    let (status, _) = host
        .send_json_as(
            Some(&token),
            "GET",
            &format!("/api/files/{file_id}/preview?size=1024"),
            None,
        )
        .await;
    assert_eq!(status, StatusCode::FORBIDDEN);
}

#[cfg(unix)]
#[tokio::test]
async fn symlinks_out_of_the_share_get_no_preview() {
    let host = TestHost::new().await;
    save_jpeg(&host.outside_dir.path().join("private.jpg"), 80, 60, 50);
    std::os::unix::fs::symlink(
        host.outside_dir.path().join("private.jpg"),
        host.shared_path().join("link.jpg"),
    )
    .unwrap();

    // The listing may show the link, but opening it is refused.
    let (_, listing) = host.browse("/").await;
    if let Some(entry) = listing["entries"]
        .as_array()
        .unwrap()
        .iter()
        .find(|entry| entry["name"] == "link.jpg")
    {
        let file_id = entry["id"].as_str().unwrap();
        let response = get_preview(&host, file_id, "1024", None).await;
        assert_ne!(response.status(), StatusCode::OK);
    }
}
