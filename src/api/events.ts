// Live folder updates (client_api_changes.txt §3): one pinned WebSocket to
// GET /api/events per browsing session.
//
//  - Watches the folders that have a screen open (hooks/folder-events.ts),
//    re-sending "watch" whenever that set changes.
//  - "changed" → folderChanged(), and the folder screen re-fetches itself.
//  - Reconnects with backoff (1 s, 2 s, 4 s … 30 s), and after any gap
//    re-fetches the open folders, since missed changes aren't replayed.
//  - 4401 / HTTP 401: the session ended → log in again, then reconnect.
//    4000 (replaced), 403 (no "browse"), a pin mismatch or a revoked device:
//    stop. Folder screens still work, just without live updates.
//  - Closed while the app is in the background; reconnects on return.

import { AppState } from "react-native";
import * as Tls from "../../modules/riftview-tls";
import type { HostRecord } from "../../data/hosts";
import { folderChanged, onWatchedFoldersChange, watchedFolders } from "../hooks/folder-events";
import { DeviceRemovedError, forgetToken, validToken } from "./auth";
import { baseUrl } from "./client";
import { eventsPath } from "./paths";

const OPEN_TIMEOUT_MS = 15_000;
const MAX_BACKOFF_MS = 30_000;

type Connection = { socket: Tls.PinnedSocket | null; token: string; open: boolean };

type HostMessage =
  | { type: "watching"; folders: { share_id: string; path: string }[] }
  | { type: "changed"; share_id: string; path: string }
  | { type: "error"; message: string };

/** Starts live updates for `host`. Returns a function that stops them. */
export function startLiveUpdates(host: HostRecord): () => void {
  let stopped = false; // stop() was called, or a close we must not retry
  let background = AppState.currentState === "background";

  /** The current connection; events from older ones are ignored. */
  let current: Connection | null = null;
  let attempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let openTimer: ReturnType<typeof setTimeout> | null = null;
  /** True after any gap (reconnect, back from background): re-fetch on open. */
  let missedChanges = false;
  let lastWatch = "";

  function clearTimers() {
    if (retryTimer) clearTimeout(retryTimer);
    if (openTimer) clearTimeout(openTimer);
    retryTimer = openTimer = null;
  }

  function disconnect() {
    clearTimers();
    const conn = current;
    current = null;
    conn?.socket?.close();
  }

  function giveUp() {
    stopped = true;
    disconnect();
  }

  function scheduleReconnect() {
    if (stopped || background) return;
    const delay = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempt);
    attempt++;
    retryTimer = setTimeout(connect, delay);
  }

  function sendWatch() {
    if (!current?.open || !current.socket) return;
    const message = JSON.stringify({
      type: "watch",
      folders: watchedFolders().map((f) => ({ share_id: f.shareId, path: f.path })),
    });
    if (message === lastWatch) return;
    lastWatch = message;
    current.socket.send(message);
  }

  async function connect() {
    retryTimer = null;
    if (stopped || background || current) return;
    let token: string;
    try {
      token = await validToken(host);
    } catch (e) {
      if (e instanceof DeviceRemovedError) giveUp();
      else scheduleReconnect(); // host unreachable: try again later
      return;
    }
    if (stopped || background || current) return;

    const conn: Connection = { socket: null, token, open: false };
    current = conn;
    conn.socket = Tls.openSocket(
      {
        url: baseUrl(host).replace(/^https:/, "wss:") + eventsPath,
        headers: { Authorization: `Bearer ${token}` },
        pin: host.pin,
      },
      {
        onOpen() {
          if (current !== conn) return;
          if (openTimer) clearTimeout(openTimer);
          openTimer = null;
          conn.open = true;
          attempt = 0;
          lastWatch = "";
          sendWatch(); // right after connecting (§3.2)
          if (missedChanges) {
            missedChanges = false;
            for (const f of watchedFolders()) folderChanged(f.shareId, f.path);
          }
        },
        onMessage(text) {
          if (current !== conn) return;
          let msg: HostMessage;
          try {
            msg = JSON.parse(text);
          } catch {
            return;
          }
          if (msg.type === "changed") folderChanged(msg.share_id, msg.path);
          // "watching" confirms the list; "error" keeps the previous list. Nothing to do.
        },
        onClose(e) {
          if (current !== conn) return;
          current = null;
          clearTimers();
          missedChanges = true;
          if (stopped) return;
          if (e.pinMismatch || e.code === 4000 || e.status === 403) return giveUp();
          if (e.code === 4401 || e.status === 401) {
            // Session ended: drop the token so connect() logs in again.
            forgetToken(host, conn.token);
          }
          scheduleReconnect();
        },
      },
    );
    // The upgrade can hang on a bad network: give up on this try and retry.
    openTimer = setTimeout(() => {
      if (current !== conn || conn.open) return;
      disconnect();
      missedChanges = true;
      scheduleReconnect();
    }, OPEN_TIMEOUT_MS);
  }

  const unwatch = onWatchedFoldersChange(() => {
    // Screens mount and unmount in bursts during navigation: send once, after them.
    setTimeout(sendWatch, 0);
  });

  const appState = AppState.addEventListener("change", (state) => {
    if (state === "background") {
      background = true;
      if (current) missedChanges = true;
      disconnect();
    } else if (state === "active" && background) {
      background = false;
      missedChanges = true;
      attempt = 0;
      connect();
    }
  });

  connect();

  return () => {
    stopped = true;
    unwatch();
    appState.remove();
    disconnect();
  };
}
