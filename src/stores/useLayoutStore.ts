import { create } from 'zustand';
import { persist } from 'zustand/middleware';

interface Preferences {
    narrow: boolean;
    compact: boolean;
    setNarrow: (value: boolean) => void;
    setCompact: (value: boolean) => void;
}

export const useLayoutStore = create<Preferences>()(
    persist(
        (set) => ({
            narrow: false,
            compact: false,
            setNarrow: (narrow) => set({ narrow }),
            setCompact: (compact) => set({ compact }),
        }),
        { name: 'antigravity_layout' },
    ),
);
