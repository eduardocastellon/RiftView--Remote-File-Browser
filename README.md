# RiftView — Remote File Browser (host API)

A self-hosted Rust service that lets your paired devices browse and download folders you choose to share. It runs on your computer and is reached over your LAN or any VPN you like (Tailscale, Radmin, Hamachi…). No cloud service involved. See [planning.md](planning.md) for the full specification.

> **Status:** phases 1–6 are done: secure filesystem layer, read API, HTTPS, device pairing, login and permissions, the download engine (streaming, resume with `ETag`/`If-Range`, SHA-256 verification, transfer limits), resumable chunked uploads, file management (rename, move, new folder, delete to the Trash), live folder updates over a WebSocket, and previews (smaller full-screen pictures, cached on disk). Cross-platform packaging (phase 8) is next.

## Requirements

Rust (stable) and **libheif** (HEIC/AVIF previews), which RiftView links to:

| OS | Install |
|---|---|
| macOS | `brew install libheif` |
| Debian / Ubuntu | `sudo apt install libheif-dev` (needs libheif 1.17 or newer) |
| Fedora | `sudo dnf install libheif-devel` |
| Windows | `vcpkg install libheif` |

## Quick start

```bash
cargo run                                     # start the server (same as `serve`)

# in another terminal
cargo run -- share add Photos ~/Pictures      # share a folder (read-only)
cargo run -- share add Inbox ~/Inbox --writable
cargo run -- share list                       # shares with their IDs
cargo run -- share rename shr_… "Holiday Photos"   # change the name devices see
cargo run -- share set-writable shr_… yes     # allow changes (uploads…); `no` = read-only
cargo run -- share remove shr_…               # stop sharing (the folder isn't touched)
cargo run -- pair                             # shows a 6-digit code; approve the device
cargo run -- devices                          # list paired devices
cargo run -- rename dev_… "Work phone"        # your own name for a device (omit to clear)
cargo run -- revoke dev_…                     # cut a device off immediately
cargo run -- info                             # addresses and certificate pin
```

## How it fits together

| Listener | Default | Who uses it |
|---|---|---|
| Device API, **HTTPS** | `0.0.0.0:7878` (all interfaces) | Paired devices (the React Native app) |
| Admin API, plain HTTP | `127.0.0.1:7879` (this computer only) | The `riftview-api` commands above |

- **HTTPS identity:** a self-signed certificate is created on first run. Devices learn its pin during pairing and refuse any other certificate afterwards.
- **Pairing:** six-digit code shown on the host, entered on the device. The code is never sent over the network (SPAKE2). A wrong guess burns the code. The host user then approves the device as read-only or full access.
- **Login:** every connection, the device signs a single-use challenge with its Ed25519 key and gets a session token (1 hour).
- **Admin API:** loopback only, and it also needs the token in `<data dir>/admin_token`, which only your OS user can read.
- **Storage:** shares, devices, device permissions and unfinished uploads live in a SQLite database, `riftview.db`, in the data folder. Settings and secrets stay as files.
- **Deletes** always go to the Trash of the disk the item is on, so the host user can put things back. Only a disk with no Trash at all gets a permanent delete; any other Trash problem deletes nothing. **Moves between disks** run as background jobs: copy under a hidden name, then delete the original only once the copy is complete.
- **Live updates:** devices keep a WebSocket open (`/api/events`) and say which folders are on screen. When anything changes in one (Finder on the host, another device, or the device itself), the host sends `{"type":"changed","share_id":…,"path":…}` and the device re-fetches that folder. The host watches a share's folder on disk (FSEvents on macOS) only while some device is watching a folder in it.
- **Previews:** `GET /api/files/{id}/preview?size=1024|2048` returns a small JPEG (PNG if the picture uses transparency) instead of the full original. On macOS QuickLook makes them (photos incl. HEIC and RAW, video frames, PDFs, Office/iWork documents); if it can't, and on Linux/Windows, built-in decoders do (JPEG, PNG, GIF, WebP, BMP, TIFF, HEIC/AVIF via libheif, cover art in audio files). Finished previews are kept in `<data dir>/previews/` (1 GiB, least recently used removed) and carry an `ETag`, so devices can keep them and revalidate with a `304`. Listings mark files with previews as `"preview": true`.
- **Uploads:** partial data is written to a hidden `.riftview-upload-<id>.part` file in the target folder, so finishing is an instant rename on the same disk. Devices never see these files.

Client developers: the exact protocol is in [docs/auth-protocol.md](docs/auth-protocol.md).

## Configuration

`config.json` in the data folder (created on first run):

| Field | Default | |
|---|---|---|
| `bind` | `0.0.0.0:7878` | Device API address. Use a specific IP (e.g. your Tailscale `100.x.y.z`) to listen on one interface only. |
| `admin_bind` | `127.0.0.1:7879` | Must be loopback. |
| `session_lifetime_secs` | `3600` | |
| `auth_rate_limit_per_minute` | `20` | Pairing/login requests per IP. |
| `max_concurrent_transfers` | `16` | Transfers running at once, all devices: downloads, hash requests, upload chunks, finishing uploads. (Old name `max_concurrent_downloads` still accepted.) |
| `max_transfers_per_device` | `4` | The same, per device. (Old name `max_downloads_per_device` still accepted.) |
| `max_upload_bytes` | `10737418240` (10 GiB) | Largest file a device may upload. Uploads also need the file size + 1 GiB free on the disk. |
| `max_uploads_per_device`, `max_uploads_total` | `4`, `32` | Unfinished uploads open at once. |
| `upload_expiry_secs` | `86400` (24 h) | Unfinished uploads with no new chunk for this long are deleted. |
| `chunk_upload_timeout_secs` | `300` | Time allowed to receive one upload chunk. |
| `listing_cache_secs` | `30` | How long a folder listing is reused while the folder is unchanged (pages of big folders don't re-read it). `0` = off. |
| `max_event_connections_per_device` | `2` | Live-update WebSockets one device may keep open; a new one closes its oldest. |
| `preview_cache_bytes` | `1073741824` (1 GiB) | Disk space for saved previews; least recently used are deleted when full. |
| `max_concurrent_previews` | `4` | Previews made at once; extra requests wait their turn. |
| `max_list_limit`, `max_dir_entries`, `request_timeout_secs`, `max_request_body_bytes` | | Resource limits |

Environment overrides: `RIFTVIEW_DATA_DIR`, `RIFTVIEW_BIND`, `RUST_LOG`.

Data folder (owner-only permissions):

| File | Holds |
|---|---|
| `riftview.db` (+ `-wal`, `-shm`) | Shares, devices, device permissions, unfinished uploads, move jobs (SQLite) |
| `config.json` | Settings above |
| `admin_token` | Secret for the admin API |
| `tls/` | Self-signed certificate and its private key |
| `previews/` | Saved previews (safe to delete; they're made again when needed) |


| OS | Path |
|---|---|
| macOS | `~/Library/Application Support/RiftView` |
| Linux | `$XDG_DATA_HOME/riftview` or `~/.local/share/riftview` |
| Windows | `%APPDATA%\RiftView` |

## Device API

| Method | Endpoint | Needs |
|---|---|---|
| GET | `/api/health`, `/api/version` | — |
| POST | `/api/pairing/initiate`, `/api/pairing/complete` | — (rate-limited) |
| GET | `/api/pairing/{id}` | — (rate-limited) |
| POST | `/api/auth/challenge`, `/api/auth/session` | — (rate-limited) |
| DELETE | `/api/auth/session` | login |
| GET | `/api/devices/me`, `/api/host` | login |
| GET | `/api/shares`, `/api/shares/{id}` | `browse` |
| GET | `/api/shares/{id}/files?path=&sort=&order=&offset=&limit=` | `browse` |
| GET | `/api/files/{id}` | `browse` |
| GET | `/api/files/{id}/download` (supports `Range` + `If-Range`, sends `ETag`) | `read` |
| GET | `/api/files/{id}/preview?size=1024\|2048` → JPEG/PNG (`ETag`, `If-None-Match` → `304`; `415` if no preview) | `read` |
| GET | `/api/files/{id}/hash` → `{sha256, size, etag}` (no request timeout; cached) | `read` |
| POST | `/api/transfers` (start an upload) | `upload` + writable share |
| GET | `/api/transfers`, `/api/transfers/{id}` (my unfinished uploads, progress) | `upload` |
| PUT | `/api/transfers/{id}/chunks/{index}` (4 MiB chunk, `X-Chunk-SHA256`) | `upload` + writable share |
| POST | `/api/transfers/{id}/complete` (whole-file SHA-256 check, save; renames on a clash) | `upload` + writable share |
| DELETE | `/api/transfers/{id}` (cancel) | `upload` |
| POST | `/api/files/{id}/rename` `{name}` (`409` if taken) | `rename` + writable share |
| POST | `/api/files/{id}/move` `{share_id?, path}`: `200` item, or `202` job when moving to another disk | `move` + both shares writable |
| POST | `/api/shares/{id}/directories` `{path, name}` (new folder) | `upload` + writable share |
| DELETE | `/api/files/{id}` (file or whole folder) → `{deleted: "trash"\|"permanent"}` | `delete` + writable share |
| GET, DELETE | `/api/jobs/{id}` (move job progress / cancel) | `move` |
| GET (WebSocket) | `/api/events`: send `{"type":"watch","folders":[{share_id, path}]}`, receive `{"type":"changed",share_id,path}` | `browse` |

Errors are JSON: `{"error":{"code":"not_found","message":"not found"}}`. They never contain host paths.

## Security model (filesystem)

- Devices address files as `(share id, relative path)`. File IDs are an opaque encoding of that pair and are re-checked on every use.
- Paths are parsed strictly: `..`, backslashes, NUL bytes and drive prefixes are rejected, not "cleaned up".
- All access goes through a [`cap-std`](https://docs.rs/cap-std) handle on the share root, which keeps lookups inside the share at the OS level. Symlinks pointing outside a share are hidden and can't be opened.
- Shares may not overlap each other or the data folder. Only the host can create shares.

## Layout

```
src/
  api/         device API handlers (thin)
  admin/       host-only admin API + admin token
  auth/        pairing (SPAKE2), login sessions, devices & permissions, rate limit
  filesystem/  resolver, shares, browsing, metadata, uploads, rename/move/delete, copying — no HTTP
  jobs/        background moves between disks
  events/      live folder updates: change feed, disk watchers, per-device connection limit
  previews/    previews: QuickLook (macOS), built-in decoders, JPEG/PNG encoding, disk cache
  transfers/   download streaming, ETags, SHA-256 hashing, transfer limits, uploads + cleanup
  database/    SQLite connection and numbered schema migrations (migrations/*.sql)
  storage/     atomic writes for config, admin token, certificate
  platform/    per-OS data folders and file permissions
  cli.rs       `pair`, `share`, `devices`, … commands
  tls.rs       self-signed certificate and pin
  config.rs  error.rs  state.rs  server.rs  main.rs
tests/         api, auth, security, upload, manage, events and preview tests (+ common/ reference client)
docs/          auth-protocol.md
```

## Test

```bash
cargo test
```
