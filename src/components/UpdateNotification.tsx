import { useEffect, useRef } from 'react';
import { useLocation } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { ArrowUp, CircleAlert, LoaderCircle } from 'lucide-react';
import { getVersion } from '@tauri-apps/api/app';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { version } from '../../package.json';
import i18n, { normalizeLanguageCode } from '../i18n';
import { useConfigStore } from '../stores/useConfigStore';
import { useUpdateStore } from '../stores/useUpdateStore';
import { isTauri } from '../utils/env';
import { request } from '../utils/request';
import type {
    ToolboxUpdaterCheckResult,
    ToolboxUpdaterDialogOptions,
    ToolboxUpdaterDownloadResult,
} from '../types/toolbox-updater';
import '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.css';
import '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.js';
import '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.compact.css';
import '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.compact.js';

async function checkWeb(): Promise<ToolboxUpdaterCheckResult> {
    const result = await request<{
        has_update: boolean;
        status?: 'available' | 'up-to-date' | 'no_release';
        source?: string;
        current_version: string;
        latest_version: string;
        download_url: string;
        release_notes?: string;
        published_at?: string;
    }>('check_for_updates', {});
    if (!result.status && typeof result.has_update !== 'boolean') throw new Error('Missing update status');
    return {
        status: result.status ?? (result.has_update ? 'available' : 'up-to-date'),
        current_version: result.current_version,
        latest_version: result.latest_version,
        supported: false,
        // The workspace feed serves files and has no HTML /tag/ pages.
        release_url: result.has_update && result.source !== 'ToolBox Release Server' ? result.download_url : '',
        notes: result.release_notes,
        published_at: result.published_at,
    };
}

function desktopActions() {
    let stop: (() => void) | undefined;
    let cancelled = false;
    const cancel = async () => {
        cancelled = true;
        if (stop) await invoke('toolbox_cancel_update');
    };
    const actions: ToolboxUpdaterDialogOptions = {
        download: async (version, onProgress) => {
            cancelled = false;
            const unlisten = await listen('update-progress', event => onProgress(event.payload));
            stop = unlisten;
            try {
                // A cancel or unmount can precede native listener registration.
                if (cancelled) throw new Error('已取消下载');
                const result = await invoke<ToolboxUpdaterDownloadResult>('toolbox_download_update', { version });
                if (!result?.installer_path && !result?.installerPath) throw new Error('Missing installer');
                return result;
            } finally {
                stop?.();
                stop = undefined;
            }
        },
        cancel,
        install: ({ version, installerPath }) => invoke('toolbox_install_update', { version, installerPath }),
    };
    return {
        actions,
        dispose: () => {
            void cancel().catch(() => {});
            stop?.();
            stop = undefined;
        },
    };
}

export function UpdateBadge({ sidebar = false }: { sidebar?: boolean }) {
    const { t } = useTranslation();
    const { offered, status, latest, open, percent } = useUpdateStore();
    if (!offered || !open) return null;
    const ready = status === 'ready';
    const error = status === 'error';
    const busy = status === 'downloading' || status === 'installing';
    const label = ready
        ? t('prefs.badgeReady')
        : error
          ? t('prefs.badgeRetry')
          : status === 'downloading'
            ? `${Math.max(0, Math.min(100, Math.round(percent)))}%`
            : status === 'installing'
              ? t('prefs.installing')
              : `v${latest}`;
    const title = t(ready ? 'prefs.installUpdate' : error ? 'prefs.viewError' : 'prefs.viewUpdate', {
        version: latest,
    });
    return (
        <button
            type="button"
            className={`ag-update-badge${sidebar ? ' ag-update-side' : ''}`}
            data-status={status}
            title={title}
            aria-label={`${title} · ${label}`}
            aria-haspopup="dialog"
            onClick={open}
        >
            {ready ? (
                <i />
            ) : error ? (
                <CircleAlert size={13} />
            ) : busy ? (
                <LoaderCircle size={13} className="animate-spin" />
            ) : (
                <ArrowUp size={14} />
            )}
            <span>{label}</span>
        </button>
    );
}

// One controller per main window. Navigating or changing language must not
// replace the dialog, drop a verified installer or register another listener.
export function UpdateNotification() {
    const { i18n: language } = useTranslation();
    const { pathname } = useLocation();
    const paused = useConfigStore(s => s.config?.silent_mode);
    const loaded = useUpdateStore(s => !!s.settings);
    const render = useRef<(() => void) | null>(null);
    useEffect(() => {
        render.current?.();
    }, [language.language, paused, loaded]);

    useEffect(() => {
        const updater = window.ToolboxUpdaterDialog;
        if (!updater) return;
        const native = isTauri();
        const desktop = native ? desktopActions() : undefined;
        const store = useUpdateStore.getState;
        let disposed = false;
        let unlisten: (() => void) | undefined;
        let timer: number | undefined;
        let destroy: (() => void) | undefined;

        async function start() {
            const currentVersion = native ? await getVersion().catch(() => version) : version;
            if (disposed || !updater) return;
            void store().load();
            const instance = updater.createCompact({
                ...desktop?.actions,
                currentVersion,
                language: () => normalizeLanguageCode(i18n.language),
                paused: () => !!useConfigStore.getState().config?.silent_mode || !store().settings,
                get installHint() {
                    return i18n.t('prefs.installHint');
                },
                check: async () => {
                    const result = native
                        ? await invoke<ToolboxUpdaterCheckResult>('toolbox_check_update')
                        : await checkWeb();
                    if (
                        !['available', 'up-to-date', 'no_release'].includes(result?.status ?? '') ||
                        (result.status === 'available' && !result.latest_version)
                    ) {
                        throw new Error('Incomplete update response');
                    }
                    if (!disposed) {
                        void store()
                            .recordCheck()
                            .catch(() => console.warn('[Updater] Could not save the check time'));
                    }
                    return result;
                },
                openRelease: native
                    ? undefined
                    : async url => {
                          const link = new URL(url);
                          if (!['https:', 'http:'].includes(link.protocol)) throw new Error('Invalid release link');
                          window.open(link.href, '_blank', 'noopener,noreferrer');
                      },
                autoCheck: {
                    read: store().readAutoCheck,
                    onChange: auto_check => store().save({ auto_check }),
                },
                onStateChange: state => {
                    if (!disposed) store().sync(state);
                },
                onProgress: progress => {
                    const percent = Math.round(progress?.percent ?? 0);
                    if (!disposed && percent !== store().percent) useUpdateStore.setState({ percent });
                },
            });
            render.current = instance.refreshPresentation;
            destroy = instance.destroy;
            const open = () => {
                if (disposed) return;
                instance.open(store().offered ? { skipCheck: true } : { forceCheck: true });
            };
            useUpdateStore.setState({ open });
            if (native) {
                void listen('app://trigger-update', open)
                    .then(off => {
                        if (disposed) off();
                        else unlisten = off;
                    })
                    .catch(() => console.warn('[Updater] Native shortcut unavailable'));
            }
            timer = window.setTimeout(async () => {
                if (disposed || store().status !== 'idle') return;
                const due = await request<boolean>('should_check_updates').catch(() => false);
                if (
                    due &&
                    (await store().readAutoCheck()) &&
                    !disposed &&
                    store().status === 'idle' &&
                    !useConfigStore.getState().config?.silent_mode
                ) {
                    await instance.check();
                }
            }, 2000);
        }
        void start();
        return () => {
            disposed = true;
            window.clearTimeout(timer);
            unlisten?.();
            desktop?.dispose();
            destroy?.();
            render.current = null;
            useUpdateStore.setState({ open: undefined, offered: false });
        };
    }, []);

    return pathname === '/' || pathname === '/settings' ? null : <UpdateBadge sidebar />;
}
