// A host-made preview of a file (api/previews.ts) for a component to show.
//
//   const { uri, status } = usePreview(entry, 2048, { active: true, shareId });
//
// - A kept preview for this version of the file shows on the first render,
//   with no request.
// - Otherwise it's fetched only while `active`; turning it off, or closing
//   the screen, cancels the request.
// - status: "loading" (may still arrive), "ready" (uri set), "none" (no
//   preview: not marked previewable, no "read", refused, or it failed).

import { useEffect, useMemo, useState } from "react";
import { isAborted } from "../api/client";
import type { FileEntry } from "../api/files";
import { fetchPreview, keptPreview, previewRefused, type PreviewSize } from "../api/previews";
import { useSessionInfo } from "./session-info";

export type PreviewStatus = "loading" | "ready" | "none";

export function usePreview(
  entry: FileEntry | null | undefined,
  size: PreviewSize,
  opts: { active: boolean; shareId?: string; urgent?: boolean },
): { uri: string | null; status: PreviewStatus } {
  const { host, permissions } = useSessionInfo();
  // Permissions not loaded yet: try anyway (a 403 is remembered like a refusal).
  const canRead = permissions.length === 0 || permissions.includes("read");
  const wanted = !!entry && entry.type === "file" && !!entry.preview && canRead;

  // Identifies this version of the file; size/modified_ms change when it's edited.
  const id = entry?.id;
  const fileSize = entry?.size;
  const modified = entry?.modified_ms;
  const version = `${id}|${fileSize}|${modified}|${size}`;

  const versionEntry = useMemo<FileEntry | null>(
    () => (id ? { id, name: "", type: "file", path: entry?.path ?? "/", size: fileSize, modified_ms: modified, preview: true } : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `version` covers what matters
    [version],
  );

  const kept = useMemo(
    () => (host && wanted && versionEntry ? keptPreview(host, versionEntry, size) : null),
    [host, wanted, versionEntry, size],
  );
  const refused = useMemo(
    () => !!host && wanted && !!versionEntry && !kept && previewRefused(host, versionEntry, size),
    [host, wanted, versionEntry, kept, size],
  );

  const [fetched, setFetched] = useState<{ version: string; uri: string | null } | null>(null);
  const { active, shareId, urgent } = opts;

  useEffect(() => {
    if (!active || !host || !wanted || !versionEntry || kept || refused) return;
    const controller = new AbortController();
    fetchPreview({ host, entry: versionEntry, size, shareId, urgent, signal: controller.signal }).then(
      (uri) => setFetched({ version, uri }),
      (e) => {
        if (!isAborted(e)) setFetched({ version, uri: null });
      },
    );
    return () => controller.abort();
  }, [active, host, wanted, versionEntry, kept, refused, size, shareId, urgent, version]);

  if (!wanted || refused) return { uri: null, status: "none" };
  if (kept) return { uri: kept, status: "ready" };
  if (fetched?.version === version) return fetched.uri ? { uri: fetched.uri, status: "ready" } : { uri: null, status: "none" };
  return { uri: null, status: "loading" };
}
