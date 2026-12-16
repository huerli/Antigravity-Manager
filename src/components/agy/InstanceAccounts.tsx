import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { AgyCatalog, AgyInstance, AgySnapshot } from '../../hooks/useAgyTasks';
import { cn } from '../../utils/cn';
import { CopyButton, Directory, InstanceState, input, muted, secondary } from './Controls';
import { SetupActions, useInstanceSetup } from './InstanceSetup';

const limit = 128;
type Account = AgyCatalog['accounts'][number];

export function instanceIssue(items: AgyInstance[], catalog?: AgyCatalog) {
    if (!catalog) return 'common.loading';
    if (!catalog.supported) return 'agy.unsupported';
    if (!items.length) return 'agy.selectAccount';
    if (items.length > limit) return 'agy.maxInstances';
    if (items.some(item => !catalog.accounts.some(account => account.id === item.account_id))) return 'agy.removeMissing';
    if (items.some(item => !/^[a-z][a-z0-9_-]{0,31}$/.test(item.name))) return 'agy.aliasHint';
    if (new Set(items.map(item => item.name)).size < items.length) return 'agy.duplicateName';
    const projects = items.map(item => item.project.trim().replace(/\/+$/, '')).filter(Boolean);
    if (new Set(projects).size < projects.length) return 'agy.duplicateProject';
}

export default function InstanceAccounts({ catalog, data, items, setItems, locked, saving, instance, refresh, setAccountBusy }: {
    setAccountBusy: (busy: boolean) => void;
    catalog: AgyCatalog;
    data: AgySnapshot;
    items: AgyInstance[];
    setItems: (items: AgyInstance[]) => void;
    locked: boolean;
    saving: boolean;
    instance?: string | null;
    refresh: () => void;
}) {
    const { t } = useTranslation();
    const [query, setQuery] = useState('');
    const setup = useInstanceSetup(locked, setAccountBusy, refresh);
    const disabled = locked || setup.busy;
    const selected = new Map(items.map(item => [item.account_id, item]));
    const accounts = new Map(catalog.accounts.map(account => [account.id, account]));
    // Keep the rows stable while editing. Show the current instance first on opening.
    const configured = new Map(data.settings.instances.map(item => [item.account_id, item]));
    const first = data.settings.instances.find(item => item.name === instance);
    const ids = new Set([...(first ? [first.account_id] : []), ...configured.keys(), ...accounts.keys()]);
    const rows = [...ids].filter(id => {
        const account = accounts.get(id);
        if (!account && !selected.has(id)) return false;
        if (locked && !selected.has(id)) return false;
        const name = configured.get(id)?.name || account?.suggested_name;
        return (account?.label + ' ' + name).toLowerCase().includes(query.trim().toLowerCase());
    });
    const available = rows.filter(id => !selected.has(id) && accounts.has(id));

    function include(ids: Iterable<string>) {
        const next = [...items];
        for (const id of ids) {
            if (next.length >= limit) break;
            const account = accounts.get(id);
            if (!account || selected.has(id)) continue;
            next.push({ account_id: id, name: account.suggested_name, project: '' });
        }
        return next;
    }

    // Existing selections (even missing accounts) retain their slots and edits.
    // A full batch uses catalog order for additions, never the filtered rows.
    const full = include(accounts.keys());
    const targets = full.map(item => accounts.get(item.account_id)).filter((account): account is Account => !!account);
    const skipped = accounts.size - targets.length;
    const current = setup.progress?.ids[setup.progress.done];

    function update(id: string, patch: Partial<AgyInstance>) {
        setItems(items.map(item => item.account_id === id ? { ...item, ...patch } : item));
    }

    return (
        <>
            <div className="px-4 py-3 space-y-2 text-xs">
                <div className="flex items-center gap-2">
                    <input type="search" className={input} aria-label={t('agy.search')} placeholder={t('agy.search')}
                        value={query} onChange={e => setQuery(e.target.value)} />
                    <span className="tabular-nums">{items.length}/{limit}</span>
                    {!locked && <button className={cn(secondary, 'shrink-0')} disabled={setup.busy || !available.length || items.length >= limit}
                        onClick={() => setItems(include(available))}>{t(query ? 'agy.addMatches' : 'agy.addAll')}</button>}
                </div>
                <SetupActions targets={targets} selected={selected} skipped={skipped} filtered={!!query.trim()}
                    locked={locked} setup={setup} initializeAll={() => {
                        setItems(full);
                        void setup.process(targets);
                    }} />
            </div>
            <div className="overflow-y-auto overscroll-contain flex-1 min-h-[120px] px-4 text-xs divide-y divide-gray-200 dark:divide-base-300">
                {!rows.length && <p className={cn(muted, 'py-4 text-center')}>{t(query ? 'common.empty' : 'agy.noAccounts')}</p>}
                {rows.map(id => {
                    const account = accounts.get(id);
                    const item = selected.get(id);
                    const saved = configured.get(id);
                    const worker = data.instances.find(i => i.name === saved?.name);
                    const result = setup.results.get(id);
                    let status = result?.status ?? worker?.status ?? 'unchecked';
                    if (!account) status = worker?.status === 'disabled' ? 'disabled' : 'missing';
                    else if (data.running && worker && status !== 'mismatch') status = worker.status;
                    else if (!result && setup.attempted.has(id)) status = 'unchecked';
                    return (
                        <div key={id} className="space-y-2 py-3">
                            <div className="flex items-center gap-2">
                                <label className="flex items-center gap-2 min-w-0 flex-1">
                                    <input type="checkbox" className="w-4 h-4 shrink-0 accent-blue-600"
                                        disabled={disabled || (!item && items.length >= limit)} checked={!!item}
                                        onChange={e => setItems(e.target.checked ? include([id]) : items.filter(i => i.account_id !== id))} />
                                    <span title={account?.label ?? item?.name} className="text-sm font-medium truncate">{account?.label ?? item?.name}</span>
                                </label>
                                {data.running && worker && <span className={muted}>{t('agy.instanceLoad', worker)}</span>}
                                {item && (current === id ? <span className="text-blue-600 dark:text-blue-400">{t('agy.setup.working')}</span> :
                                    <>
                                        {status === 'ready' && result?.source && <span className={muted}>{t('agy.setup.' + result.source)}</span>}
                                        <InstanceState status={status} />
                                    </>)}
                            </div>
                            {item && <>
                                <div className="grid sm:grid-cols-[9rem_minmax(0,1fr)] gap-2">
                                    <input className={cn(input, 'font-mono')} aria-label={t('agy.alias')} title={t('agy.aliasHint')}
                                        placeholder={t('agy.alias')} maxLength={32} disabled={disabled} spellCheck={false}
                                        value={item.name} onChange={e => update(id, { name: e.target.value })} />
                                    <Directory required={false} value={item.project} disabled={disabled}
                                        label={t('agy.binding')} onChange={project => update(id, { project })} />
                                </div>
                                {account && <div className="flex items-center gap-1.5 flex-wrap">
                                    {!locked && status !== 'ready' && <button className={cn(secondary, 'text-blue-700 dark:text-blue-400')}
                                        disabled={setup.busy} onClick={() => setup.process([account])}>
                                        {t(setup.attempted.has(id) ? 'agy.setup.retryOne' : 'agy.setup.one')}
                                    </button>}
                                    <CopyButton value={account.login_command} label={t('agy.copyLogin')} />
                                    <button className={secondary} disabled={saving || setup.busy}
                                        onClick={() => setup.process([account], true)}>
                                        {t(setup.checking === id ? 'common.loading' : 'agy.check')}
                                    </button>
                                </div>}
                            </>}
                        </div>
                    );
                })}
            </div>
        </>
    );
}
