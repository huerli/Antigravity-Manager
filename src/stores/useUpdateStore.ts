import { create } from 'zustand';
import { version } from '../../package.json';
import { request } from '../utils/request';
import type { UpdateState, UpdateStatus } from '../types/toolbox-updater';

interface Preferences {
    auto_check: boolean;
    last_check_time: number;
    check_interval_hours: number;
}

type Patch = Partial<Pick<Preferences, 'auto_check' | 'check_interval_hours'>>;

interface UpdateStore {
    settings?: Preferences;
    loadFailed: boolean;
    current: string;
    latest: string;
    status: UpdateStatus;
    offered: boolean;
    failedStep?: 'check' | 'download' | 'verify' | 'install';
    percent: number;
    open?: () => void;
    load: () => Promise<void>;
    readAutoCheck: () => Promise<boolean>;
    save: (patch: Patch) => Promise<void>;
    recordCheck: () => Promise<void>;
    sync: (state: UpdateState) => void;
}

// All three writers share one preferences file. Serialize partial writes and
// reads so a launch check cannot revert a preference that just changed.
let queue = Promise.resolve();
function serialize(job: () => Promise<void>) {
    const next = queue.then(job);
    queue = next.catch(() => {});
    return next;
}

export const useUpdateStore = create<UpdateStore>((set, get) => ({
    current: version,
    latest: '',
    status: 'idle',
    offered: false,
    loadFailed: false,
    percent: 0,
    readAutoCheck: async () => {
        await queue;
        return get().settings?.auto_check ?? false;
    },
    load: () =>
        serialize(async () => {
            set({ loadFailed: false });
            try {
                const settings = await request<Preferences>('get_update_settings');
                set({ settings });
            } catch {
                set({ loadFailed: true });
            }
        }),
    save: settings =>
        serialize(async () => {
            await request<void>('save_update_settings', { settings });
            const current = get().settings;
            if (current) set({ settings: { ...current, ...settings } });
        }),
    recordCheck: () =>
        serialize(async () => {
            await request<void>('update_last_check_time');
            const settings = get().settings;
            if (settings) set({ settings: { ...settings, last_check_time: Math.floor(Date.now() / 1000) } });
        }),
    sync: state => {
        const { status, currentVersion: current, latestVersion: latest, installerPath } = state;
        // The server can return a version number even if there is no upgrade.
        const offered =
            !!latest &&
            (status === 'available' ||
                (get().offered &&
                    get().latest === latest &&
                    ['downloading', 'ready', 'installing', 'error'].includes(status)));
        let failedStep: UpdateStore['failedStep'];
        if (status === 'error') {
            if (!offered) failedStep = 'check';
            else if (installerPath) failedStep = 'install';
            else if (/sha-?256|校验失败|checksum|digest mismatch/i.test(state.error)) failedStep = 'verify';
            else failedStep = 'download';
        }
        set({ current, latest, status, offered, failedStep, percent: state.progress?.percent ?? 0 });
    },
}));
