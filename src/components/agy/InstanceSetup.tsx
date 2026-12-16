import { useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ListChecks, Square } from 'lucide-react';
import { checkInstance, initializeInstance, type AgyCatalog, type InstanceResult } from '../../hooks/useAgyTasks';
import { cn } from '../../utils/cn';
import { danger, muted, primary, secondary } from './Controls';

type Account = AgyCatalog['accounts'][number];
type Progress = { ids: string[]; done: number; stopping: boolean };

// One in-flight native call. Closing the drawer detaches its result and stops
// the queue, while a user-initiated stop still accounts for the current call.
export function useInstanceSetup(locked: boolean, setBusy: (busy: boolean) => void, refresh: () => void) {
    const operation = useRef<AbortController | null>(null);
    const [checking, setChecking] = useState('');
    const [checkFailed, setCheckFailed] = useState(false);
    const [stopped, setStopped] = useState<{ done: number; total: number }>();
    const [progress, setProgress] = useState<Progress>();
    const [results, setResults] = useState(new Map<string, InstanceResult>());
    const [attempted, setAttempted] = useState(new Set<string>());

    useLayoutEffect(() => {
        const abort = () => operation.current?.abort();
        window.addEventListener('pagehide', abort);
        return () => {
            window.removeEventListener('pagehide', abort);
            abort();
            operation.current = null;
        };
    }, []);

    useLayoutEffect(() => {
        if (locked) operation.current?.abort();
    }, [locked]);

    function stop() {
        operation.current?.abort();
        setProgress(current => current && { ...current, stopping: true });
    }

    async function process(accounts: Account[], checkingOnly = false) {
        if (operation.current || !accounts.length || (locked && !checkingOnly)) return;
        const token = new AbortController();
        operation.current = token;
        setBusy(true);
        setCheckFailed(false);
        const ids = accounts.map(account => account.id);
        if (checkingOnly) {
            setChecking(ids[0]);
        } else {
            setStopped(undefined);
            // Only completed calls from this batch can count as ready. Keep
            // untouched results when retrying a subset of the accounts.
            setResults(previous => {
                const next = new Map(previous);
                for (const id of ids) next.delete(id);
                return next;
            });
            setAttempted(previous => new Set([...previous, ...ids]));
            setProgress({ ids, done: 0, stopping: false });
        }

        let done = 0;
        try {
            for (const account of accounts) {
                if (token.signal.aborted) break;
                let result: InstanceResult;
                try {
                    result = checkingOnly ? await checkInstance(account) : await initializeInstance(account);
                } catch {
                    // Never display IPC payloads or private credential diagnostics.
                    result = { status: 'error' };
                }
                if (operation.current !== token) return;
                done++;
                if (checkingOnly && result.status === 'error') setCheckFailed(true);
                setResults(previous => {
                    const last = previous.get(account.id);
                    if (checkingOnly && last?.status === 'ready' && result.status === 'ready') return previous;
                    return new Map(previous).set(account.id, result);
                });
                if (!checkingOnly) setProgress(current => current && { ...current, done: current.done + 1 });
            }
        } finally {
            if (operation.current === token) {
                operation.current = null;
                if (!checkingOnly && done < ids.length) setStopped({ done, total: ids.length });
                setBusy(false);
                setChecking('');
                setProgress(undefined);
                refresh();
            }
        }
    }

    return { process, stop, checking, checkFailed, stopped, progress, results, attempted, busy: !!checking || !!progress };
}

export function SetupActions({ targets, selected, skipped, filtered, locked, setup, initializeAll }: {
    targets: Account[];
    selected: ReadonlyMap<string, unknown>;
    skipped: number;
    filtered: boolean;
    locked: boolean;
    setup: ReturnType<typeof useInstanceSetup>;
    initializeAll: () => void;
}) {
    const { t } = useTranslation();
    const { progress, results, attempted, busy } = setup;
    const included = targets.filter(account => selected.has(account.id) && attempted.has(account.id));
    const retry = included.filter(account => results.get(account.id)?.status !== 'ready');
    let existing = 0, manager = 0, manual = 0, failed = 0, remaining = 0;
    for (const account of included) {
        const result = results.get(account.id);
        if (!result) remaining++;
        else if (result.status === 'signed_out') manual++;
        else if (result.status !== 'ready') failed++;
        else if (result.source === 'manager') manager++;
        else existing++;
    }

    return (
        <div className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
                {progress ? <>
                    <progress className="flex-1 min-w-12 h-2 accent-blue-600" value={progress.done} max={progress.ids.length}
                        aria-label={t('agy.setup.progress')} />
                    <span className="tabular-nums" role="status">{progress.done}/{progress.ids.length}</span>
                    <button className={secondary} disabled={progress.stopping} onClick={setup.stop}>
                        <Square size={12} />{t(progress.stopping ? 'agy.setup.stopping' : 'agy.setup.stop')}
                    </button>
                </> : <>
                    <button className={primary} disabled={busy || locked || filtered || !targets.length} onClick={initializeAll}>
                        <ListChecks size={15} />{t('agy.setup.all')} ({targets.length})
                    </button>
                    {!!retry.length && <button className={secondary} disabled={busy || locked || filtered}
                        onClick={() => setup.process(retry)}>{t('agy.setup.retry')} ({retry.length})</button>}
                </>}
            </div>
            <p className={cn(muted, 'leading-relaxed')}>
                {t(locked ? 'agy.setup.locked' : 'agy.setup.help')}
                {filtered && !locked && ' ' + t('agy.setup.filtered')}
                {!!skipped && !locked && ' ' + t('agy.setup.skipped', { skipped })}
            </p>
            {setup.checkFailed && <p className={danger} role="alert">{t('agy.setup.checkFailed')}</p>}
            {setup.stopped && <p role="status">{t('agy.setup.stopped', setup.stopped)}</p>}
            {!progress && !!included.length && <p role="status" className="font-medium leading-relaxed tabular-nums">
                {t('agy.setup.summary', { existing, manager, manual, failed, remaining })}
            </p>}
        </div>
    );
}
