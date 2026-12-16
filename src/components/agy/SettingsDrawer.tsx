import { useEffect, useRef, useState } from 'react';
import { Square, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { loadCatalog, type AgyCatalog, type AgyRun, type AgySnapshot } from '../../hooks/useAgyTasks';
import { useAccountStore } from '../../stores/useAccountStore';
import { cn } from '../../utils/cn';
import { CopyButton, Directory, button, danger, dangerButton, dangerSolid, input, muted, primary, secondary } from './Controls';
import InstanceAccounts, { instanceIssue } from './InstanceAccounts';

const tabs = ['general', 'accounts', 'mcp'] as const;

export default function SettingsDrawer({ data, busy, run, close, instance, refresh }: {
    data: AgySnapshot;
    busy: boolean;
    run: AgyRun;
    close: () => void;
    instance?: string | null;
    refresh: () => void;
}) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);
    const email = useAccountStore(s => s.activeClients.agy_email);
    const [root, setRoot] = useState(data.settings.root);
    const [port, setPort] = useState(String(data.settings.port));
    const [concurrency, setConcurrency] = useState(data.settings.concurrency);
    const [items, setItems] = useState(data.settings.instances);
    const [isolated, setIsolated] = useState(items.length > 0);
    const [tab, setTab] = useState<typeof tabs[number]>(instance && data.running ? 'accounts' : 'general');
    const [error, setError] = useState('');
    const [accountBusy, setAccountBusy] = useState(false);
    const [catalog, setCatalog] = useState<AgyCatalog>();
    const [catalogError, setCatalogError] = useState('');
    const [attempt, setAttempt] = useState(0);
    const [confirmStop, setConfirmStop] = useState(false);
    const locked = data.settings.enabled || data.running;
    const invalidPort = !Number.isInteger(Number(port)) || Number(port) < 1024 || Number(port) > 65535 || Number(port) === 8045;
    const issue = isolated && !catalogError ? instanceIssue(items, catalog) : undefined;

    useEffect(() => {
        const node = dialog.current!;
        node.showModal();
        return () => node.close();
    }, []);

    useEffect(() => {
        let stale = false;
        setCatalogError('');
        loadCatalog().then(result => { if (!stale) setCatalog(result); })
            .catch(err => { if (!stale) setCatalogError(String(err)); });
        return () => { stale = true; };
    }, [attempt]);

    useEffect(() => {
        if (!locked) setConfirmStop(false);
    }, [locked]);

    async function stopScheduler() {
        if (accountBusy || busy || !locked) return;
        setError('');
        try {
            await run('configure', { ...data.settings, enabled: false });
            setConfirmStop(false);
        } catch (err) {
            setError(String(err));
        }
    }

    async function enable() {
        if (accountBusy || busy || locked) return;
        setError('');
        try {
            const instances = isolated ? items.map(item => ({ ...item, project: item.project.trim() })) : [];
            const settings = { root: root.trim(), port: Number(port), concurrency, instances, enabled: true };
            if (isolated) {
                const bindings = new Map(catalog?.accounts.map(account => [account.id, account.binding]));
                if (instances.some(item => !bindings.get(item.account_id))) {
                    setError(t('agy.setup.changed'));
                    return;
                }
                // Transient identity checks belong to this request only.
                const expected_bindings = Object.fromEntries(instances.map(({ account_id }) =>
                    [account_id, bindings.get(account_id)!]));
                if (await run('configure', { ...settings, expected_bindings })) close();
            } else if (await run('configure', settings)) close();
        } catch (err) {
            setError(String(err).includes('AGY_ACCOUNT_CHANGED') ? t('agy.setup.changed') : String(err));
        }
    }

    return (
        <dialog ref={dialog} aria-labelledby="agy-settings" onCancel={e => { e.preventDefault(); if (!busy) close(); }}
            className="m-0 ml-auto h-full max-h-full w-full max-w-xl p-0 bg-white dark:bg-base-100 text-gray-900 dark:text-base-content text-sm backdrop:bg-black/30">
            <div className="h-full flex flex-col overflow-hidden">
                <header className="flex justify-between items-center px-4 pt-4 pb-2">
                    <h2 id="agy-settings" className="font-semibold text-lg">{t('agy.configure')}</h2>
                    <button className={secondary} disabled={busy} aria-label={t('common.close')} onClick={close}><X size={16} /></button>
                </header>
                <div className="flex border-b border-gray-200 dark:border-base-300 px-4 gap-4">
                    {tabs.map(key => <button key={key} disabled={accountBusy} aria-pressed={tab === key} onClick={() => setTab(key)}
                        className={cn('py-2 border-b-2', tab === key ? 'border-blue-500 text-blue-600 dark:text-blue-400' : 'border-transparent')}>
                        {t('agy.tabs.' + key)}{key === 'accounts' && isolated && ' (' + items.length + ')'}
                    </button>)}
                </div>
                {tab === 'general' && <section className="p-4 space-y-4 overflow-y-auto overscroll-contain flex-1">
                    <fieldset disabled={locked || busy} className="space-y-3 min-w-0">
                        <legend className="font-medium">{t('agy.root')}</legend>
                        <Directory value={root} onChange={setRoot} label={t('agy.rootHint')} disabled={locked || busy} />
                        <div className="grid grid-cols-2 gap-3">
                            <label>{t('agy.port')}
                                <input type="number" className={input} min="1024" max="65535" required value={port} onChange={e => setPort(e.target.value)} />
                            </label>
                            <label>{t('agy.globalLimit')}
                                <select className={input} value={concurrency} onChange={e => setConcurrency(Number(e.target.value))}>
                                    {[1, 2, 3, 4].map(n => <option key={n}>{n}</option>)}
                                </select>
                            </label>
                        </div>
                    </fieldset>
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="font-medium">{t(isolated ? 'agy.multi' : 'agy.single')}</span>
                        <button className={cn(secondary, 'text-xs')} onClick={() => setTab('accounts')}>{t('agy.manage')}</button>
                    </div>
                    <p className={cn(muted, 'text-xs leading-5')}>{t(isolated ? 'agy.routing' : 'agy.accountNote')}</p>
                    <p className="text-xs leading-5 text-gray-600 dark:text-gray-300">{t('agy.safety')}</p>
                    <section className="space-y-2 border-t border-gray-200 dark:border-base-300 pt-4">
                        <h3 className="font-semibold">Antigravity CLI</h3>
                        <p className="break-all select-text">{data.cli || t('agy.missingCli')}</p>
                        {!isolated && email && <p>{t('agy.clientRecord', { email: email.slice(0, 1) + '•••@•••' })}</p>}
                    </section>
                </section>}
                <section className={cn('min-h-0 flex-1 flex-col overflow-auto', tab === 'accounts' ? 'flex' : 'hidden')}>
                    <div className="grid grid-cols-2 mx-4 mt-3 gap-1 p-1 bg-gray-100 dark:bg-base-200 rounded-lg">
                        {[false, true].map(multi => <button key={String(multi)}
                            disabled={locked || busy || accountBusy || (multi && catalog?.supported === false)} aria-pressed={isolated === multi}
                            className={cn(button, 'text-xs', isolated === multi && 'bg-white dark:bg-base-300 shadow-sm')}
                            onClick={() => { setIsolated(multi); setError(''); }}>{t(multi ? 'agy.multi' : 'agy.single')}</button>)}
                    </div>
                    {catalogError ? <p role="alert" className={cn(danger, 'p-4')}>{catalogError}
                        <button className={secondary} onClick={() => setAttempt(n => n + 1)}>{t('common.retry')}</button>
                    </p> : !catalog ? <p className="p-4">{t('common.loading')}</p> : !catalog.supported ?
                        <p className="p-4">{t('agy.unsupported')}</p> :
                        isolated ? <InstanceAccounts catalog={catalog} items={items} setItems={setItems} locked={locked || busy} saving={busy}
                            data={data} instance={instance} refresh={refresh} setAccountBusy={setAccountBusy} /> :
                            <div className="p-4 space-y-3">
                                <p>{t('agy.accountNote')}</p>
                                <p className={muted}>{t('agy.routing')}</p>
                            </div>}
                </section>
                {tab === 'mcp' && <section className="p-4 overflow-y-auto flex-1 space-y-3">
                    <h3 className="font-semibold">{t('agy.connect')}</h3>
                    <p className={muted}>{t('agy.instructions')}</p>
                    <pre className="select-text rounded-md whitespace-pre-wrap break-all text-xs p-3 bg-gray-100 dark:bg-base-200">{data.command}</pre>
                    <CopyButton value={data.command} label={t('agy.copyCommand')} />
                    {isolated && <p>{t('agy.routing')}</p>}
                </section>}
                <footer className="border-t border-gray-200 dark:border-base-300 px-4 py-3 text-xs space-y-2">
                    {error && <p role="alert" className={cn(danger, 'max-h-20 overflow-auto')}>{error}</p>}
                    {locked ? (confirmStop ? (
                        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-rose-200 dark:border-rose-900/60 bg-rose-50/70 dark:bg-rose-950/30 px-3 py-2">
                            <p className="text-rose-800 dark:text-rose-200 min-w-0 flex-1">{t('agy.stopConfirm')}</p>
                            <div className="flex items-center gap-2 shrink-0">
                                <button type="button" className={secondary} disabled={busy} onClick={() => setConfirmStop(false)}>{t('common.cancel')}</button>
                                <button type="button" className={dangerSolid} disabled={busy || accountBusy} onClick={stopScheduler}>{t('agy.confirmStop')}</button>
                            </div>
                        </div>
                    ) : (
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <p className={cn(muted, 'min-w-0 flex-1')}>{t('agy.stopFirst')}</p>
                            <button type="button" className={cn(dangerButton, 'shrink-0')} disabled={busy || accountBusy} onClick={() => setConfirmStop(true)}>
                                <Square size={12} className="fill-current" />{t('agy.stop')}
                            </button>
                        </div>
                    )) :
                        <div className="flex items-center justify-between gap-3">
                            <p className={muted} aria-live="polite">{issue ? t(issue) : invalidPort ? t('agy.reserved') :
                                !root.trim() ? t('agy.setRoot') : t(isolated ? 'agy.multi' : 'agy.single')}</p>
                            <button className={cn(primary, 'shrink-0')} disabled={accountBusy || busy || !root.trim() || invalidPort || !!issue || (isolated && !catalog)}
                                onClick={enable}>{t('agy.enable')}</button>
                        </div>}
                </footer>
            </div>
        </dialog>
    );
}
