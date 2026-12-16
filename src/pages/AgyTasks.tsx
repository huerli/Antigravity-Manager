import { useState } from 'react';
import { Activity, RefreshCw, Settings2, Terminal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import ModalDialog from '../components/common/ModalDialog';
import { CopyButton, InstanceState, input, danger, muted, panel, primary, secondary } from '../components/agy/Controls';
import NewTask from '../components/agy/NewTask';
import SettingsDrawer from '../components/agy/SettingsDrawer';
import { TaskDetails, TaskList } from '../components/agy/TaskHistory';
import { useAgyTasks } from '../hooks/useAgyTasks';
import { cn } from '../utils/cn';

type Confirmation = { action: 'stop' } | { action: 'clear'; instance?: string | null } | { action: 'cancel'; id: string };
const tabs = ['new', 'list', 'output'] as const;

export function Component() {
    const { t } = useTranslation();
    const { snapshot: data, instance, switchInstance, switching, error, busy, refresh, id, select, run } = useAgyTasks();
    const [tab, setTab] = useState<typeof tabs[number]>('new');
    const [drawer, setDrawer] = useState(false);
    const [confirm, setConfirm] = useState<Confirmation>();
    const [failure, setFailure] = useState('');

    if (!data) return (
        <div className="m-auto max-w-md p-4 text-center text-sm break-words">
            {error || t('common.loading')}
            {error && <button onClick={refresh} className={secondary}>{t('common.retry')}</button>}
        </div>
    );

    const { settings, running, signed_in } = data;
    const jobs = switching ? [] : data.jobs;
    const current = settings.instances.find(item => item.name === instance);
    const worker = data.instances.find(item => item.name === instance);
    const status = worker?.status ?? 'unchecked';
    const blocked = current && !['ready', 'busy', 'unchecked'].includes(status);
    const active = jobs.filter(job => job.status === 'running');
    const rss = active.length && active.every(job => job.rss_bytes != null)
        ? Math.round(active.reduce((n, job) => n + (job.rss_bytes ?? 0), 0) / 1048576) + ' MiB' : '—';
    const load = current
        ? t('agy.globalLoad', { running: data.total_running, limit: settings.concurrency, queued: data.total_queued })
        : t('agy.resources', { count: active.length, limit: settings.concurrency, rss });
    const enabled = settings.enabled || running;
    const warning = failure || error || data.error || (!data.cli ? t('agy.missingCli') :
        !current && signed_in === false ? t('agy.signIn') : enabled && !running ? t('agy.offline') : '');
    const ready = running && !!data.cli && !switching && !error && (current ? !blocked : signed_in !== false);
    const job = !switching && data.selected?.id === id && (data.selected?.instance ?? null) === (instance ?? null) ? data.selected : null;
    const configure = () => { setFailure(''); setDrawer(true); };

    function view(nextId: string) {
        select(nextId);
        setTab('output');
    }

    async function handleConfirm() {
        if (!confirm) return;
        setFailure('');
        try {
            if (confirm.action === 'stop') await run('configure', { ...settings, enabled: false });
            else if (confirm.action === 'cancel') await run('agy_cancel', { id: confirm.id });
            else await run('clear', { instance: confirm.instance ?? undefined });
        } catch (err) {
            setFailure(String(err));
        } finally {
            setConfirm(undefined);
        }
    }

    return (
        <div className="h-full overflow-y-auto text-gray-900 dark:text-base-content text-xs">
            <div className="flex flex-col h-full min-h-[430px] max-w-7xl mx-auto gap-3 px-3 sm:px-5 pt-2 pb-4">
                <header className="flex items-center flex-wrap gap-x-3 gap-y-1.5">
                    <label className="flex items-center gap-2 cursor-pointer">
                        <input type="checkbox" role="switch" checked={enabled} disabled={busy}
                            onChange={() => enabled ? setConfirm({ action: 'stop' }) : configure()}
                            className="toggle toggle-sm toggle-primary" />
                        <span className="text-base font-semibold">{t('agy.title')}</span>
                    </label>
                    {current ? (
                        <div className="flex items-center gap-2 min-w-0 max-w-full">
                            <select className={cn(input, 'max-w-[180px] py-1 text-xs font-mono')} value={instance ?? ''}
                                title={instance ?? ''} aria-label={t('agy.instance')} disabled={busy}
                                onChange={e => { setFailure(''); switchInstance(e.target.value); }}>
                                {settings.instances.map(item => <option value={item.name} key={item.name}>{item.name}</option>)}
                            </select>
                            <InstanceState status={status} />
                            <span className={cn(muted, 'hidden min-[1024px]:inline whitespace-nowrap')}>
                                {t('agy.instanceLoad', { running: worker?.running ?? 0, queued: worker?.queued ?? 0 })}
                            </span>
                        </div>
                    ) : <span title={data.cli ?? ''} className={cn('px-2.5 py-1 rounded-full', signed_in === true
                        ? 'bg-emerald-50 text-emerald-800 dark:bg-emerald-900/30 dark:text-emerald-300'
                        : 'bg-gray-100 dark:bg-base-200')}>
                        CLI · {t(signed_in == null ? 'agy.unchecked' : signed_in ? 'agy.signedIn' : 'agy.signedOut')}
                    </span>}
                    <div className="ml-auto flex items-center gap-2">
                        <span className={cn(muted, 'hidden min-[860px]:flex items-center gap-1.5 tabular-nums')} title={t(current ? 'agy.globalLimit' : 'agy.rss')}>
                            <Activity size={15} />{load}
                        </span>
                        <details className="relative min-[860px]:hidden">
                            <summary className={cn(secondary, 'cursor-pointer list-none')} aria-label={t(current ? 'agy.globalLimit' : 'agy.rss')}><Activity size={16} /></summary>
                            <p className={cn(panel, 'absolute right-0 top-full mt-1 z-10 p-3 shadow-lg w-44')}>{load}</p>
                        </details>
                        <button className={secondary} disabled={busy} onClick={() => { setFailure(''); refresh(); }}
                            title={t('common.refresh')} aria-label={t('common.refresh')}><RefreshCw size={15} /></button>
                        <button className={secondary} disabled={busy} onClick={configure}>
                            <Settings2 size={15} />{t('agy.settings')}
                        </button>
                    </div>
                </header>
                {running && blocked && !warning && <div className={cn(danger, 'flex flex-wrap items-center gap-2')}>
                    {t('agy.loginNeeded')}
                    <button className={secondary} onClick={configure}>{t('agy.manage')}</button>
                </div>}
                {warning && <p className={cn(danger, 'max-h-20 overflow-auto shrink-0')} role="alert">{warning}</p>}
                <div className="grid grid-cols-3 gap-1 min-[860px]:hidden">
                    {tabs.map(key => <button key={key} className={tab === key ? primary : secondary} aria-pressed={tab === key}
                        onClick={() => setTab(key)}>{t('agy.' + key)}</button>)}
                </div>
                <div className="flex-1 grid gap-3 min-h-0 min-[860px]:grid-cols-[330px_minmax(0,1fr)] grid-rows-1">
                    <div className={cn('flex flex-col min-w-0 min-h-0 gap-3', tab === 'output' && 'max-[859px]:hidden')}>
                        <div className={cn(panel, 'overflow-auto min-[860px]:max-h-[75%] shrink-0 max-h-full', tab !== 'new' && 'max-[859px]:hidden')}>
                            <NewTask key={current?.account_id} instance={instance} root={current?.project || settings.root} ready={ready} busy={busy} run={run}
                                submitted={() => setTab('output')} configure={configure} />
                        </div>
                        <section className={cn(panel, 'flex-1 flex flex-col min-h-0 overflow-hidden', tab !== 'list' && 'max-[859px]:hidden')}>
                            <TaskList key={current?.account_id} jobs={jobs} busy={busy} selected={id} select={view} clear={() => setConfirm({ action: 'clear', instance })} />
                        </section>
                    </div>
                    <section className={cn(panel, 'min-w-0 min-h-0 flex flex-col overflow-hidden', tab !== 'output' && 'max-[859px]:hidden')}>
                        {job ? <TaskDetails key={job.id} job={job} busy={busy} ready={ready} run={run} visible={tab === 'output'}
                            parent={jobs.some(item => item.id === job.parent_id) ? () => view(job.parent_id!) : undefined}
                            cancel={() => setConfirm({ action: 'cancel', id: job.id })} /> :
                            <div className="m-auto max-w-sm p-5 text-center overflow-y-auto space-y-3">
                                {switching || id ? t('common.loading') : <>
                                    <Terminal className="mx-auto text-blue-500" size={30} />
                                    <h2 className="text-base font-semibold">{t('agy.start')}</h2>
                                    <p className={cn(muted, 'leading-5')}>{t('agy.guide')}</p>
                                    <div className="flex justify-center flex-wrap gap-2">
                                        {!running && <button className={primary} onClick={configure}>{t('agy.configure')}</button>}
                                        <CopyButton value={data.command} label={t('agy.copyCommand')} />
                                    </div>
                                </>}
                            </div>}
                    </section>
                </div>
                <p className={cn(muted, 'max-h-12 overflow-auto shrink-0')}>{t('agy.storage')}</p>
            </div>
            {drawer && <SettingsDrawer data={data} instance={instance} refresh={refresh} busy={busy} run={run} close={() => setDrawer(false)} />}
            {confirm && <ModalDialog isOpen title={t('agy.' + confirm.action)} confirmText={t('agy.' + confirm.action)}
                message={confirm.action === 'clear' && confirm.instance
                    ? t('agy.clearInstance', { name: confirm.instance }) : t('agy.' + confirm.action + 'Confirm')} isDestructive isLoading={busy}
                onConfirm={handleConfirm} onCancel={() => setConfirm(undefined)} />}
        </div>
    );
}
