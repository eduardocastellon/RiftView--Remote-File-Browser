// "Hide Hidden Files" preference (browse bar menu), saved in secure-store.
// On by default. Hidden = name starts with "." (.git, .DS_Store, .env…).

import * as SecureStore from "expo-secure-store";
import { createContext, useContext, useEffect, useState, type ReactNode } from "react";

const STORAGE_KEY = "riftview.hideHiddenFiles";

type HiddenFilesContextValue = {
    hideHidden: boolean;
    setHideHidden: (hide: boolean) => void;
};

const HiddenFilesContext = createContext<HiddenFilesContextValue>({
    hideHidden: true,
    setHideHidden: () => {},
});

export const isHiddenName = (name: string) => name.startsWith(".");

export function HiddenFilesProvider({ children }: { children: ReactNode }) {
    const [hideHidden, setState] = useState(true);

    // Load the saved choice once at startup (hidden until it arrives).
    useEffect(() => {
        SecureStore.getItemAsync(STORAGE_KEY)
            .then((saved) => {
                if (saved === "false") setState(false);
            })
            .catch(() => {
                // Unreadable keychain: keep the default.
            });
    }, []);

    function setHideHidden(hide: boolean) {
        setState(hide);
        SecureStore.setItemAsync(STORAGE_KEY, hide ? "true" : "false").catch(() => {
            // Couldn't save: the choice still applies until the app restarts.
        });
    }

    return <HiddenFilesContext.Provider value={{ hideHidden, setHideHidden }}>{children}</HiddenFilesContext.Provider>;
}

export const useHiddenFiles = () => useContext(HiddenFilesContext);
