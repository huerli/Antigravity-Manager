import { useLayoutEffect, useRef, useState } from 'react';
import { ArrowDown, CornerDownRight, Send, Square, Trash2 } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { pending, type AgyJob, type AgyRun } from '../../hooks/useAgyTasks';
import { cn } from '../../utils/cn';
import { CopyButton, danger, input, muted, primary, secondary, tooLong } from './Controls';
import TaskMarkdown from './TaskMarkdown';

const colors = {
    queued: 'text-amber-700 dark:text-amber-400',
    running: 'text-blue-700 dark:text-blue-400',
    succeeded: 'text-emerald-700 dark:text-emerald-400',
    cancelled: muted,
    interrupted: danger,
    timed_out: danger,
    failed: danger,
};

function Status({ job }: { job: AgyJob }) {
    const { t } = useTranslation();
    return (
        <span className={cn('inline-flex items-center gap-1.5 font-medium shrink-0', colors[job.status])}>
            <span className="rounded-full w-1.5 h-1.5 bg-current" />{t('agy.status.' + job.status)}
        </span>
    );
}

function elapsed(job: AgyJob) {
    const seconds = Math.max(0, Math.floor(((job.finished_at ?? Date.now()) - (job.started_at ?? job.created_at)) / 1000));
    return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0');
}

export function TaskList({ jobs, selected, select, clear, busy }: {
    jobs: AgyJob[];
    selected?: string;
    select: (id: string) => void;
    clear: () => void;
    busy: boolean;
}) {
    const { t } = useTranslation();
    const [filter, setFilter] = useState('');
    const visible = jobs.filter(job => !filter || job.status === filter);
    return (
        <>
            <div className="flex items-center gap-2 px-3 py-2 border-b border-gray-100 dark:border-base-200">
                <h2 className="font-semibold text-sm">{t('agy.list')} ({jobs.length})</h2>
                <select className="ml-auto bg-transparent p-1 rounded-md" aria-label={t('agy.filter')}
                    value={filter} onChange={e => setFilter(e.target.value)}>
                    <option value="">{t('agy.all')}</option>
                    {Object.keys(colors).map(key => <option key={key} value={key}>{t('agy.status.' + key)}</option>)}
                </select>
                <button className={secondary} aria-label={t('agy.clear')} title={t('agy.clear')}
                    disabled={busy || jobs.every(pending)} onClick={clear}><Trash2 size={14} /></button>
            </div>
            <div className="overflow-y-auto overscroll-contain flex-1">
                {!visible.length && <p className={cn(muted, 'text-center py-8')}>{t('agy.empty')}</p>}
                {visible.map(job => (
                    <button key={job.id} onClick={() => select(job.id)} aria-current={selected === job.id}
                        className={cn('block text-start w-full border-l-2 px-3 py-2.5 focus-visible:outline-offset-[-2px]',
                            selected === job.id ? 'border-blue-500 bg-blue-50 dark:bg-blue-900/20' :
                                'border-transparent hover:bg-gray-50 dark:hover:bg-base-200')}>
                        <span className="flex gap-2 items-center">
                            {job.parent_id && <CornerDownRight size={14} className={cn(muted, 'shrink-0')} />}
                            <span className="truncate text-sm font-medium flex-1">{job.task}</span>
                            <Status job={job} />
                        </span>
                        <span className={cn(muted, 'mt-1 flex gap-2 justify-between')}>
                            <span className="truncate" title={job.workspace}>{job.workspace.split(/[\\/]/).filter(Boolean).pop()}</span>
                            <span className="tabular-nums">{elapsed(job)}</span>
                        </span>
                    </button>
                ))}
            </div>
        </>
    );
}

export function TaskDetails({ job, busy, ready, run, cancel, parent, visible }: {
    job: AgyJob;
    busy: boolean;
    ready: boolean;
    run: AgyRun;
    cancel: () => void;
    parent?: () => void;
    visible: boolean;
}) {
    const { t } = useTranslation();
    const output = useRef<HTMLDivElement>(null);
    const [paused, setPaused] = useState(false);
    const [task, setTask] = useState('');
    const [error, setError] = useState('');
    const canContinue = ready && job.status === 'succeeded' && !!job.session_id;
    const invalid = tooLong(task);
    useLayoutEffect(() => {
        const node = output.current;
        if (node && !paused) node.scrollTop = node.scrollHeight;
    }, [job.text, job.error, paused, visible]);

    async function followUp() {
        if (!canContinue || !task.trim() || invalid || busy) return;
        setError('');
        try {
            await run('agy_continue', { id: job.id, task, timeout_secs: job.timeout_secs });
        } catch (err) {
            setError(String(err));
        }
    }

    return (
        <>
            <header className="px-4 py-2.5 border-b border-gray-100 dark:border-base-200 space-y-1">
                <div className="flex items-center gap-2 flex-wrap">
                    <Status job={job} />
                    {job.instance && <span className="truncate font-mono text-blue-600 dark:text-blue-400" title={job.instance}>{job.instance}</span>}
                    <span className={muted}>{new Date(job.created_at).toLocaleString()} · {elapsed(job)}</span>
                    {parent && <button className="text-blue-600 dark:text-blue-400" onClick={parent}>{t('agy.parent')}</button>}
                    <div className="ml-auto">
                        {pending(job) ? <button className={cn(secondary, danger)} disabled={busy} onClick={cancel}>
                            <Square size={12} />{t('agy.cancel')}
                        </button> : <CopyButton label={t('agy.copyResult')} value={job.text} />}
                    </div>
                </div>
                <div className={cn(muted, 'flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] select-text')}>
                    <span className="truncate max-w-full font-mono text-gray-600 dark:text-gray-300" title={job.workspace}>{job.workspace}</span>
                    <span aria-hidden className="opacity-40">·</span>
                    <span className="break-all">
                        {job.model || t('agy.defaultModel')} · {job.timeout_secs}s
                        {job.pid != null && ' · PID ' + job.pid}
                        {job.rss_bytes != null && ' · RSS ' + Math.round(job.rss_bytes / 1048576) + ' MiB'}
                    </span>
                </div>
            </header>
            <div className="relative flex-1 min-h-0">
                <div ref={output} tabIndex={0} aria-label={t('agy.output')}
                    className="overflow-y-auto overscroll-contain h-full px-5 py-4 select-text space-y-4 text-sm [overflow-wrap:anywhere]"
                    onScroll={e => {
                        const el = e.currentTarget;
                        setPaused(el.scrollHeight - el.scrollTop - el.clientHeight > 28);
                    }}>
                    <p className="whitespace-pre-wrap rounded-lg bg-slate-50 dark:bg-base-200/70 border border-slate-200/80 dark:border-base-300/80 border-l-[3px] border-l-blue-500 px-3.5 py-2.5 text-gray-700 dark:text-gray-200">{job.task}</p>
                    <TaskMarkdown text={job.text} />
                    {job.error && <p className={danger}>{job.error}</p>}
                    {pending(job) && <p className={muted}>{t('agy.status.' + job.status)}…</p>}
                </div>
                {paused && <button className={cn(secondary, 'absolute bottom-2 right-3 shadow')} onClick={() => setPaused(false)}>
                    <ArrowDown size={14} />{t('agy.bottom')}
                </button>}
            </div>
            <form className="px-4 py-2.5 border-t border-gray-100 dark:border-base-200" onSubmit={e => { e.preventDefault(); void followUp(); }}>
                {job.instance && <p className={cn(muted, 'mb-1 truncate text-[11px]')} title={job.instance}>
                    {t('agy.followInstance', { name: job.instance })}
                </p>}
                {(error || invalid) && <p className={cn(danger, 'mb-2')} role="alert">{invalid ? t('agy.tooLong') : error}</p>}
                <div className="flex items-end gap-2">
                    <textarea rows={2} className={cn(input, 'resize-none max-[480px]:h-24')} disabled={busy || !canContinue} value={task}
                        onChange={e => setTask(e.target.value)} aria-label={t('agy.continue')}
                        placeholder={t(canContinue ? 'agy.followUp' : 'agy.needSession')} />
                    <button className={cn(primary, 'shrink-0')} disabled={busy || !canContinue || !task.trim() || invalid}>
                        <Send size={14} />{t('agy.continue')}
                    </button>
                </div>
            </form>
        </>
    );
}
