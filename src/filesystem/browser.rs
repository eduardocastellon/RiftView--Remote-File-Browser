//! Listing the contents of one folder (never recursive, always bounded,
//! briefly cached).

use std::cmp::Ordering;
use std::sync::Arc;

use cap_std::fs::Dir;

use serde::{Deserialize, Serialize};

use super::listing_cache::{FolderStamp, ListingCache};
use super::metadata::{Entry, EntryKind};
use super::roots::Share;
use super::{FsError, RelPath, StopSignal, is_internal_name, run_blocking_stoppable};

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SortKey {
    #[default]
    Name,
    Size,
    Modified,
}

#[derive(Debug, Clone, Copy, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum SortOrder {
    #[default]
    Asc,
    Desc,
}

#[derive(Debug, Clone)]
pub struct ListOptions {
    pub sort: SortKey,
    pub order: SortOrder,

    /// How many entries to skip (for paging).
    pub offset: usize,

    /// How many entries to return at most (page size).
    pub limit: usize,

    /// Refuse folders with more entries than this, instead of loading
    /// them all into memory to sort.
    pub max_entries: usize,
}

/// One page of a folder listing.
#[derive(Debug, Serialize)]
pub struct DirListing {
    pub share_id: String,
    pub path: String,

    /// Number of visible entries in the whole folder, before paging.
    pub total: usize,

    pub offset: usize,
    pub limit: usize,
    pub entries: Vec<Entry>,
}

/// List one folder. Folders are always listed before files.
///
/// The folder's entries come from `cache` when it has a fresh copy (see
/// [`ListingCache`]); otherwise the folder is read and the result cached.
/// Either way, sorting and paging happen here, per request.
///
/// If the request is abandoned (the device goes back or disconnects, or the
/// request times out), reading stops within one entry instead of carrying
/// on through the whole folder.
pub async fn list_dir(
    share: Share,
    path: RelPath,
    options: ListOptions,
    cache: Arc<ListingCache>,
) -> Result<DirListing, FsError> {
    run_blocking_stoppable(move |stop| {
        let dir = share.open_dir(&path)?;
        // Taken *before* reading: if the folder changes while we read it,
        // the next request sees a different stamp and reads it again.
        let stamp = FolderStamp::of(&dir)?;

        let entries = match cache.get(&share.id, &path, stamp) {
            Some(cached) => cached,
            None => {
                let fresh = Arc::new(read_entries(&share, &path, &dir, &options, stop)?);
                cache.put(&share.id, &path, stamp, Arc::clone(&fresh));
                fresh
            }
        };

        Ok(one_page(&share, &path, &entries, &options))
    })
    .await
}

/// Read every visible entry of a folder (unsorted).
fn read_entries(
    share: &Share,
    path: &RelPath,
    dir: &Dir,
    options: &ListOptions,
    stop: &StopSignal,
) -> Result<Vec<Entry>, FsError> {
    let mut entries = Vec::new();

    for (count_so_far, dir_entry) in dir.entries()?.enumerate() {
        if stop.should_stop() {
            tracing::debug!(
                entries_read = count_so_far,
                "folder listing abandoned; stopped early"
            );
            return Err(FsError::Abandoned);
        }
        if count_so_far >= options.max_entries {
            return Err(FsError::TooManyEntries(options.max_entries));
        }

        // Entries we can't read are skipped rather than failing the whole
        // listing.
        let Ok(dir_entry) = dir_entry else { continue };

        // Names that aren't valid UTF-8 can't be sent through the JSON
        // API, so skip them.
        let Ok(name) = dir_entry.file_name().into_string() else {
            continue;
        };
        // RiftView's own temporary files (partial uploads and copies).
        if is_internal_name(&name) {
            continue;
        }
        let Ok(child_path) = path.join_name(&name) else {
            continue;
        };
        let Ok(file_type) = dir_entry.file_type() else {
            continue;
        };

        let metadata = if file_type.is_symlink() {
            // Follow the symlink *through our confined handle*. Links that
            // point outside the share, or point nowhere, fail here and are
            // simply not shown.
            dir.metadata(&name)
        } else {
            dir_entry.metadata()
        };
        let Ok(metadata) = metadata else { continue };

        if let Some(entry) = Entry::from_cap_metadata(&share.id, &child_path, &metadata) {
            entries.push(entry);
        }
    }

    Ok(entries)
}

/// Sort the entries as asked and cut out one page. Sorts positions rather
/// than entries, so only the page's entries are copied.
fn one_page(share: &Share, path: &RelPath, entries: &[Entry], options: &ListOptions) -> DirListing {
    let order = sorted_order(entries, options.sort, options.order);

    let page = order
        .into_iter()
        .skip(options.offset)
        .take(options.limit)
        .map(|index| entries[index].clone())
        .collect();

    DirListing {
        share_id: share.id.clone(),
        path: path.to_string(),
        total: entries.len(),
        offset: options.offset,
        limit: options.limit,
        entries: page,
    }
}

/// The positions of `entries` in display order: folders first, then by the
/// chosen key, with the name (case-insensitive, then exact) as tie-breaker
/// so the order is always stable.
fn sorted_order(entries: &[Entry], key: SortKey, order: SortOrder) -> Vec<usize> {
    // Lowercase each name once, not on every comparison.
    let lowercase_names: Vec<String> = entries
        .iter()
        .map(|entry| entry.name.to_lowercase())
        .collect();
    let by_name = |a: usize, b: usize| {
        lowercase_names[a]
            .cmp(&lowercase_names[b])
            .then_with(|| entries[a].name.cmp(&entries[b].name))
    };

    let mut positions: Vec<usize> = (0..entries.len()).collect();
    positions.sort_by(|&a, &b| {
        let (entry_a, entry_b) = (&entries[a], &entries[b]);

        // Folders always come first, regardless of sort order.
        let folders_first = is_file(entry_a).cmp(&is_file(entry_b));
        if folders_first != Ordering::Equal {
            return folders_first;
        }

        let by_chosen_key = match key {
            SortKey::Name => by_name(a, b),
            SortKey::Size => entry_a.size.cmp(&entry_b.size).then_with(|| by_name(a, b)),
            SortKey::Modified => entry_a
                .modified_ms
                .cmp(&entry_b.modified_ms)
                .then_with(|| by_name(a, b)),
        };

        match order {
            SortOrder::Asc => by_chosen_key,
            SortOrder::Desc => by_chosen_key.reverse(),
        }
    });
    positions
}

fn is_file(entry: &Entry) -> bool {
    entry.kind != EntryKind::Directory
}
