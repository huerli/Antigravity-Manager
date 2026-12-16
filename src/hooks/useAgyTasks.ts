import { useEffect, useReducer, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

export interface AgySettings {
    enabled: boolean;
    root: string;
    port: number;
    concurrency: number;
}

export interface AgyJob {
    id: string;
    task: string;
    workspace: string;
    model: string | null;
    timeout_secs: number;
    status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'timed_out' | 'interrupted';
    created_at: number;
    started_at: number | null;
    finished_at: number | null;
    pid: number | null;
    rss_bytes: number | null;
    session_id: string | null;
    text: string;
    error: string | null;
    parent_id: string | null;
}

export interface AgySnapshot {
    settings: AgySettings;
    running: boolean;
    error: string | null;
    command: string;
    cli: string | null;
    signed_in: boolean | null;
    jobs: AgyJob[];
    selected: AgyJob | null;
}

type Action = 'configure' | 'agy_submit' | 'agy_continue' | 'agy_cancel' | 'clear';

export const pending = (job: AgyJob) => job.status === 'running' || job.status === 'queued';

function dispatch<T>(action: Action | 'snapshot', args: object) {
    return invoke<T>('agy_dispatch', { action, args });
}

export function useAgyTasks() {
    const [snapshot, setSnapshot] = useState<AgySnapshot>();
    const [id, select] = useState<string>();
    const [error, setError] = useState('');
    const [busy, setBusy] = useState(false);
    const [revision, refresh] = useReducer((n: number) => n + 1, 0);
    const mounted = useRef(false);

    useEffect(() => {
        mounted.current = true;
        return () => { mounted.current = false; };
    }, []);

    // One request at a time. Discard responses from old selections and before mutations.
    useEffect(() => {
        if (busy) return;
        let stale = false;
        let loading = false;
        let timer: number;
        const poll = async () => {
            window.clearTimeout(timer);
            if (stale || loading || document.hidden) return;
            loading = true;
            let delay = 4000;
            try {
                const win = getCurrentWindow();
                if (!await win.isVisible() || await win.isMinimized() || stale) return;
                const next = await dispatch<AgySnapshot>('snapshot', { id });
                if (stale) return;
                setError('');
                setSnapshot(next);
                if (!id || !next.jobs.some(job => job.id === id)) select(next.jobs[0]?.id);
                if (next.jobs.some(pending)) delay = 1200;
            } catch (err) {
                if (!stale) setError(String(err));
            } finally {
                loading = false;
                if (!stale && !document.hidden) timer = window.setTimeout(poll, delay);
            }
        };
        void poll();
        document.addEventListener('visibilitychange', poll);
        window.addEventListener('focus', poll);
        return () => {
            stale = true;
            window.clearTimeout(timer);
            document.removeEventListener('visibilitychange', poll);
            window.removeEventListener('focus', poll);
        };
    }, [id, busy, revision]);

    async function run(action: Action, args: object = {}) {
        if (busy) return false;
        setBusy(true);
        try {
            const result = await dispatch<{ id: string } | null>(action, args);
            if (!mounted.current) return false;
            if (result?.id && (action === 'agy_submit' || action === 'agy_continue')) select(result.id);
            refresh();
            return true;
        } finally {
            if (mounted.current) setBusy(false);
        }
    }

    return { snapshot, id, select, refresh, error, busy, run };
}

export type AgyRun = ReturnType<typeof useAgyTasks>['run'];
