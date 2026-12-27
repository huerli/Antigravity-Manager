import { create } from 'zustand';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauri } from '../utils/env';
import { request } from '../utils/request';

export interface LogEntry {
    id: number;
    timestamp: number;
    level: LogLevel;
    target: string;
    message: string;
    fields: Record<string, string>;
}

export type LogLevel = 'ERROR' | 'WARN' | 'INFO' | 'DEBUG' | 'TRACE';

interface DebugConsoleState {
    isOpen: boolean;
    isEnabled: boolean;
    logs: LogEntry[];
    filter: LogLevel[];
    searchTerm: string;
    autoScroll: boolean;
    open: () => void;
    close: () => void;
    toggle: () => void;
    setEnabled: (enabled: boolean) => Promise<void>;
    checkEnabled: () => Promise<void>;
    clearLogs: () => Promise<void>;
    setFilter: (levels: LogLevel[]) => void;
    setSearchTerm: (term: string) => void;
    setAutoScroll: (enabled: boolean) => void;
}

const MAX_LOGS = 5000;
let statusRevision = 0;
let clearRevision = 0;

export const useDebugConsole = create<DebugConsoleState>(set => ({
    isOpen: false,
    isEnabled: false,
    logs: [],
    filter: ['ERROR', 'WARN', 'INFO'],
    searchTerm: '',
    autoScroll: true,
    open: () => set({ isOpen: true }),
    close: () => set({ isOpen: false }),
    toggle: () => set(state => ({ isOpen: !state.isOpen })),
    setFilter: filter => set({ filter }),
    setSearchTerm: searchTerm => set({ searchTerm }),
    setAutoScroll: autoScroll => set({ autoScroll }),
    setEnabled: async enabled => {
        ++statusRevision;
        await request(enabled ? 'enable_debug_console' : 'disable_debug_console');
        set({ isEnabled: enabled });
    },
    checkEnabled: async () => {
        const revision = ++statusRevision;
        try {
            const isEnabled = await request<boolean>('is_debug_console_enabled');
            if (revision === statusRevision) set({ isEnabled });
        } catch (error) {
            console.error('Failed to read debug console status', error);
        }
    },
    clearLogs: async () => {
        try {
            await request('clear_debug_console_logs');
            ++clearRevision;
            set({ logs: [] });
        } catch (error) {
            console.error('Failed to clear debug console', error);
        }
    },
}));

// The backend owns the log buffer. Read it when a viewer appears and release
// the live feed as soon as the last viewer closes, even during async setup.
function startFeed() {
    let active = true;
    let off: UnlistenFn | undefined;
    let timer: number | undefined;
    const desktop = isTauri();
    const refresh = async () => {
        const revision = clearRevision;
        const previous = useDebugConsole.getState().logs;
        try {
            const snapshot = await request<LogEntry[]>('get_debug_console_logs');
            if (!active || revision !== clearRevision || !Array.isArray(snapshot)) return;
            const incoming = useDebugConsole.getState().logs;
            if (!desktop || previous === incoming) {
                useDebugConsole.setState({ logs: snapshot.slice(-MAX_LOGS) });
            } else {
                // An event may arrive while fetching the initial snapshot.
                const last = snapshot[snapshot.length - 1]?.id ?? -1;
                const since = previous[previous.length - 1]?.id ?? -1;
                const newer = incoming.filter(log => log.id > last && log.id > since);
                useDebugConsole.setState({ logs: snapshot.concat(newer).slice(-MAX_LOGS) });
            }
        } catch (error) {
            if (active) console.warn('Failed to read debug logs', error);
        } finally {
            if (active && !desktop) timer = window.setTimeout(refresh, 2000);
        }
    };
    if (desktop) {
        void listen<LogEntry>('log-event', ({ payload }) => {
            if (active) useDebugConsole.setState(s => ({ logs: s.logs.concat(payload).slice(-MAX_LOGS) }));
        })
            .then(unlisten => {
                if (!active) return unlisten();
                off = unlisten;
                void refresh();
            })
            .catch(error => {
                if (active) {
                    console.warn('Failed to subscribe to debug logs', error);
                    void refresh();
                }
            });
    } else {
        void refresh();
    }
    return () => {
        active = false;
        if (timer !== undefined) clearTimeout(timer);
        off?.();
    };
}

let viewers = 0;
let stopFeed: (() => void) | undefined;
export function watchDebugLogs() {
    if (++viewers === 1) stopFeed = startFeed();
    return () => {
        if (--viewers === 0) {
            stopFeed?.();
            stopFeed = undefined;
        }
    };
}
