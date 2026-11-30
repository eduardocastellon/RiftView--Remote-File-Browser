// The app's cache: what Settings shows as "Storage used" and empties with
// "Clear cache", and what's kept under CACHE_CAP (1 GB).
//
// What grows (and is capped / cleared):
//   Caches/Opened/<file>/…        originals downloaded to preview or "Open" a file
//   Caches/Previews/<host>/…      the host's preview pictures (api/previews.ts)
// Over the cap, the oldest are deleted first (by when they were downloaded)
// until the cache is back under it. A file that was just downloaded, or is
// being written, is never deleted.
//
// Never touched here: Partial downloads (so transfers can resume), files
// picked for upload, and Documents/Downloads (the user's own downloads,
// visible in the Files app).

import { Directory, File, Paths } from "expo-file-system";
import { Image } from "expo-image";
import { forgetPreviewCache } from "./previews";

/** 1 GB. */
export const CACHE_CAP = 1024 * 1024 * 1024;
/** Files newer than this are in use (being written, or just opened). */
const RECENT_MS = 2 * 60 * 1000;

const openedDir = () => new Directory(Paths.cache, "Opened");
const previewsDir = () => new Directory(Paths.cache, "Previews");

/** One thing that can be deleted: an opened file's folder, or one preview file. */
type Item = { entry: File | Directory; bytes: number; time: number };

function filesIn(dir: Directory): File[] {
    const out: File[] = [];
    try {
        for (const item of dir.list()) {
            if (item instanceof Directory) out.push(...filesIn(item));
            else out.push(item as File);
        }
    } catch {
        // Gone or unreadable: nothing to count.
    }
    return out;
}

function items(): Item[] {
    const out: Item[] = [];
    // Opened: one folder per file, deleted as a whole.
    const opened = openedDir();
    if (opened.exists) {
        for (const item of opened.list()) {
            if (!(item instanceof Directory)) continue;
            const files = filesIn(item);
            out.push({
                entry: item,
                bytes: files.reduce((sum, f) => sum + (f.size || 0), 0),
                time: Math.max(0, ...files.map((f) => f.lastModified ?? 0)),
            });
        }
    }
    // Previews: each picture (and its little .json) on its own.
    const previews = previewsDir();
    if (previews.exists) {
        for (const f of filesIn(previews)) out.push({ entry: f, bytes: f.size || 0, time: f.lastModified ?? 0 });
    }
    return out;
}

function deleteQuietly(entry: File | Directory) {
    try {
        if (entry.exists) entry.delete();
    } catch {
        // In use or already gone: harmless in a cache.
    }
}

/** Bytes in the app's cache folder (everything in it, not only what's capped). */
export function cacheUsage(): number {
    try {
        return Paths.cache.size ?? 0;
    } catch {
        return 0;
    }
}

let enforcing = false;

/**
 * Deletes the oldest opened files and previews until they fit in CACHE_CAP.
 * `keep`: the file:// URI of something in use (e.g. the file just opened).
 */
export function enforceCacheCap(keep?: string): void {
    if (enforcing) return;
    enforcing = true;
    try {
        const all = items();
        let total = all.reduce((sum, i) => sum + i.bytes, 0);
        if (total <= CACHE_CAP) return;
        const now = Date.now();
        all.sort((a, b) => a.time - b.time); // oldest first
        for (const item of all) {
            if (total <= CACHE_CAP) break;
            if (now - item.time < RECENT_MS) continue;
            if (keep && (keep.startsWith(item.entry.uri) || item.entry.uri.startsWith(keep))) continue;
            deleteQuietly(item.entry);
            total -= item.bytes;
        }
    } catch {
        // Best effort: try again next time.
    } finally {
        enforcing = false;
    }
}

/** Settings → Clear cache: opened files, previews and the image cache. */
export async function clearCache(): Promise<void> {
    deleteQuietly(openedDir());
    deleteQuietly(previewsDir());
    forgetPreviewCache();
    await Image.clearDiskCache().catch(() => false);
    Image.clearMemoryCache().catch(() => false);
}
