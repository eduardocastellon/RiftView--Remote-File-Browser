// Routes the native module's byte-progress events to whoever started each
// request (by requestId). One native listener for the whole app.

import { addProgressListener, type ProgressEvent } from "../../modules/riftview-tls";

type Listener = (bytes: number, total: number) => void;

const listeners = new Map<string, Listener>();
let subscribed = false;

function ensureSubscribed() {
  if (subscribed) return;
  subscribed = true;
  addProgressListener((e: ProgressEvent) => listeners.get(e.requestId)?.(e.bytes, e.total));
}

/** Calls `listener` with byte progress for `requestId` until the returned function is called. */
export function onRequestProgress(requestId: string, listener: Listener): () => void {
  ensureSubscribed();
  listeners.set(requestId, listener);
  return () => {
    listeners.delete(requestId);
  };
}
