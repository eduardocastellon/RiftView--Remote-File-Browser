// What a browsing session knows about its host: the saved host record, this
// phone's permissions (GET /api/devices/me) and the shares with their
// `writable` flags (GET /api/shares). Used to decide which actions to offer
// (phase6_above_reqs.md §1). Reload with refresh(), e.g. after a 403, since the
// host user can change permissions or the writable flag at any time (§11).

import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from "react";
import { getHost, type HostRecord } from "../../data/hosts";
import { DeviceRemovedError } from "../api/auth";
import { getMe, type Permission } from "../api/devices";
import { canManage, listShares, type ManageAction, type Share } from "../api/files";

export type SessionSnapshot = { host: HostRecord; permissions: Permission[]; shares: Share[] };

type SessionInfoValue = {
    host: HostRecord | null;
    permissions: Permission[];
    shares: Share[];
    shareById: (shareId: string | undefined) => Share | undefined;
    /** Permission present AND the share writable. */
    can: (action: ManageAction, shareId: string | undefined) => boolean;
    /** Reloads permissions and shares from the host. */
    refresh: () => Promise<SessionSnapshot>;
    /** The saved host record (no network). */
    loadHost: () => Promise<HostRecord>;
};

const SessionInfoContext = createContext<SessionInfoValue | null>(null);

export function useSessionInfo(): SessionInfoValue {
    const value = useContext(SessionInfoContext);
    if (!value) throw new Error("useSessionInfo must be used inside a session (SessionInfoProvider).");
    return value;
}

export function SessionInfoProvider({ deviceId, children }: { deviceId: string; children: ReactNode }) {
    const [host, setHost] = useState<HostRecord | null>(null);
    const [permissions, setPermissions] = useState<Permission[]>([]);
    const [shares, setShares] = useState<Share[]>([]);
    const hostPromise = useRef<Promise<HostRecord> | null>(null);

    const loadHost = useCallback(() => {
        hostPromise.current ??= getHost(deviceId).then((record) => {
            if (!record) throw new DeviceRemovedError("This host isn't saved on this phone anymore.");
            setHost(record);
            return record;
        });
        // Let a failed lookup be retried.
        hostPromise.current.catch(() => {
            hostPromise.current = null;
        });
        return hostPromise.current;
    }, [deviceId]);

    const refresh = useCallback(async (): Promise<SessionSnapshot> => {
        const record = await loadHost();
        const [me, list] = await Promise.all([getMe(record), listShares(record)]);
        setPermissions(me.permissions);
        setShares(list);
        return { host: record, permissions: me.permissions, shares: list };
    }, [loadHost]);

    const value = useMemo<SessionInfoValue>(() => {
        const shareById = (shareId: string | undefined) => shares.find((s) => s.id === shareId);
        return {
            host,
            permissions,
            shares,
            shareById,
            can: (action, shareId) => canManage(action, permissions, shareById(shareId)),
            refresh,
            loadHost,
        };
    }, [host, permissions, shares, refresh, loadHost]);

    return <SessionInfoContext.Provider value={value}>{children}</SessionInfoContext.Provider>;
}
