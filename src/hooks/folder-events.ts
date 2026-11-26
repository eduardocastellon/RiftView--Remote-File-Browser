// "This folder changed": lets an upload, move, rename or delete, or the host's
// live updates (api/events.ts), tell any open folder screen showing that
// folder to reload. App-wide, keyed by share + path.
//
// The folders that have a screen open are also the folders the live-updates
// connection asks the host to watch (watchedFolders / onWatchedFoldersChange).

import { useEffect, useRef } from "react";

type Listener = () => void;

export type WatchedFolder = { shareId: string; path: string };

type Entry = WatchedFolder & { listeners: Set<Listener> };

// Insertion order = order the screens opened, so the newest folders are last.
const folders = new Map<string, Entry>();
const watchListeners = new Set<() => void>();

const keyOf = (shareId: string, path: string) => `${shareId}|${path || "/"}`;

/** The host watches at most this many folders per connection. */
const MAX_WATCHED = 16;

/** Parent folder of a path inside a share: "/a/b/c.txt" → "/a/b", "/x" → "/". */
export function parentFolder(path: string): string {
  const i = path.lastIndexOf("/");
  return i <= 0 ? "/" : path.slice(0, i);
}

/** Tells every screen showing these folders to reload. */
export function folderChanged(shareId: string, ...paths: string[]): void {
  for (const path of new Set(paths)) {
    folders.get(keyOf(shareId, path))?.listeners.forEach((l) => l());
  }
}

/** Folders with a screen open, newest last (at most 16: the newest ones). */
export function watchedFolders(): WatchedFolder[] {
  return [...folders.values()].slice(-MAX_WATCHED).map(({ shareId, path }) => ({ shareId, path }));
}

/** Calls `listener` whenever the set of open folders changes. Returns an unsubscribe. */
export function onWatchedFoldersChange(listener: () => void): () => void {
  watchListeners.add(listener);
  return () => watchListeners.delete(listener);
}

/** Calls `onChange` whenever folderChanged() names this folder. */
export function useFolderChanged(shareId: string | undefined, path: string, onChange: () => void): void {
  const latest = useRef(onChange);
  useEffect(() => {
    latest.current = onChange;
  });
  useEffect(() => {
    if (!shareId) return;
    const key = keyOf(shareId, path);
    const listener = () => latest.current();
    let entry = folders.get(key);
    const added = !entry;
    if (!entry) folders.set(key, (entry = { shareId, path: path || "/", listeners: new Set() }));
    entry.listeners.add(listener);
    if (added) watchListeners.forEach((l) => l());
    return () => {
      entry.listeners.delete(listener);
      if (entry.listeners.size === 0) {
        folders.delete(key);
        watchListeners.forEach((l) => l());
      }
    };
  }, [shareId, path]);
}
