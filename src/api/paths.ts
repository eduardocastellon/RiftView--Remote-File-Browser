// This file will store the paths the api fetches
// Any path the api fetches will be imported from here
// Example: export const pairPath: string = "/device/api"

export const DEFAULT_PORT = 7878;

// Public
export const healthPath = "/api/health";
export const versionPath = "/api/version";

// Pairing (client_reqs.md §7)
export const pairingInitiatePath = "/api/pairing/initiate";
export const pairingCompletePath = "/api/pairing/complete";
export const pairingStatusPath = (pairingId: string) => `/api/pairing/${encodeURIComponent(pairingId)}`;

// Login (§8)
export const authChallengePath = "/api/auth/challenge";
export const authSessionPath = "/api/auth/session";

// After login (§9)
export const devicesMePath = "/api/devices/me";
export const hostInfoPath = "/api/host";
export const sharesPath = "/api/shares";
export const sharePath = (shareId: string) => `${sharesPath}/${encodeURIComponent(shareId)}`;
export const shareFilesPath = (shareId: string) => `${sharePath(shareId)}/files`;
export const filePath = (fileId: string) => `/api/files/${encodeURIComponent(fileId)}`;
export const fileDownloadPath = (fileId: string) => `${filePath(fileId)}/download`;
export const fileHashPath = (fileId: string) => `${filePath(fileId)}/hash`;
/** size: longest side in pixels, exactly 256, 1024 or 2048 (client_api_changes.txt §3). */
export const filePreviewPath = (fileId: string, size: number) => `${filePath(fileId)}/preview?size=${size}`;

// File management (phase6_above_reqs.md §4–8)
export const fileRenamePath = (fileId: string) => `${filePath(fileId)}/rename`;
export const fileMovePath = (fileId: string) => `${filePath(fileId)}/move`;
export const shareDirectoriesPath = (shareId: string) => `${sharePath(shareId)}/directories`;
export const jobPath = (jobId: string) => `/api/jobs/${encodeURIComponent(jobId)}`;

// Live folder updates, WebSocket (client_api_changes.txt §3)
export const eventsPath = "/api/events";

// Uploads (phase6_above_reqs.md §3)
export const transfersPath = "/api/transfers";
export const transferPath = (uploadId: string) => `${transfersPath}/${encodeURIComponent(uploadId)}`;
export const transferChunkPath = (uploadId: string, index: number) => `${transferPath(uploadId)}/chunks/${index}`;
export const transferCompletePath = (uploadId: string) => `${transferPath(uploadId)}/complete`;
