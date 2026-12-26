import { useEffect, useReducer, useRef, useState } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { getCurrentWindow } from '@tauri-apps/api/window';

export interface AgyInstance {
    account_id: string;
    name: string;
    project: string;
}

export type InstanceStatus = 'unchecked' | 'ready' | 'signed_out' | 'mismatch' | 'busy' | 'missing' | 'disabled' | 'unsupported' | 'error';

export interface AgyCatalog {
    supported: boolean;
    accounts: { id: string; binding: string; label: string; suggested_name: string; login_command: string }[];
}

export interface AgySettings {
    enabled: boolean;
    root: string;
    port: number;
    concurrency: number;
    instances: AgyInstance[];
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
    instance: string | null;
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
    instances: { name: string; status: InstanceStatus; running: number; queued: number }[];
    resolved_instance: string | null;
    total_running: number;
    total_queued: number;
}

type Action = 'configure' | 'agy_submit' | 'agy_continue' | 'agy_cancel' | 'clear';

export const pending = (job: AgyJob) => job.status === 'running' || job.status === 'queued';

function dispatch<T>(action: Action | 'snapshot' | 'catalog' | 'check_instance' | 'initialize_instance', args: object) {
    return invoke<T>('agy_dispatch', { action, args });
}

export const loadAgySnapshot = () => dispatch<AgySnapshot>('snapshot', {});
export const loadCatalog = () => dispatch<AgyCatalog>('catalog', {});
export const checkInstance = ({ id, binding }: AgyCatalog['accounts'][number]) =>
    dispatch<InstanceResult>('check_instance', { account_id: id, binding });

export interface InstanceResult {
    status: InstanceStatus;
    source?: 'existing' | 'manager';
}
export const initializeInstance = ({ id, binding }: AgyCatalog['accounts'][number]) =>
    dispatch<InstanceResult>('initialize_instance', { account_id: id, binding });

export function useAgyTasks() {
    const [snapshot, setSnapshot] = useState<AgySnapshot>();
    const [instance, setInstance] = useState<string>();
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
                const next = await dispatch<AgySnapshot>('snapshot', { id, instance });
                if (stale) return;
                // The single-CLI serializer omits empty lists in persisted settings.
                next.settings.instances ??= [];
                next.instances ??= [];
                setError('');
                setSnapshot(next);
                if (!id || !next.jobs.some(job => job.id === id)) select(next.jobs[0]?.id);
                if (next.total_running || next.total_queued || next.jobs.some(pending)) delay = 1200;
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
    }, [id, instance, busy, revision]);

    function switchInstance(name?: string) {
        select(undefined);
        setInstance(name);
    }

    async function run(action: Action, args: object = {}) {
        if (busy) return false;
        setBusy(true);
        try {
            const result = await dispatch<{ id: string } | null>(action, args);
            if (!mounted.current) return false;
            if (action === 'configure') {
                // A saved alias can now refer to a different account.
                switchInstance();
                setSnapshot(undefined);
            }
            if (result?.id && (action === 'agy_submit' || action === 'agy_continue')) select(result.id);
            refresh();
            return true;
        } finally {
            if (mounted.current) setBusy(false);
        }
    }

    // Do not expose another instance's history while the requested snapshot is pending.
    const switching = !!instance && instance !== snapshot?.resolved_instance;
    return { snapshot, instance: instance ?? snapshot?.resolved_instance, switchInstance, switching, id, select, refresh, error, busy, run };
}

export type AgyRun = ReturnType<typeof useAgyTasks>['run'];
