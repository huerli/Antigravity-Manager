import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ListChecks, Monitor, Search, Trash2, Users, X } from 'lucide-react';
import { useAccountStore } from '../../stores/useAccountStore';
import { recommend, type Row } from '../../utils/accountOverview';
import { Dialog, Segments } from '../layout/Workbench';
import { showToast } from '../common/ToastContainer';
import { AccountCard } from './AccountCard';
import { AccountSort, useAccountSort, useSortMotion } from './AccountSort';
import { ExportAccounts } from './AccountTransfer';
import type { useWorkspace } from './AccountWorkspace';

type Workspace = ReturnType<typeof useWorkspace>;

function BulkActions({ results, workspace }: { results: Row[]; workspace: Workspace }) {
    const { t } = useTranslation();
    const { marked, setMarked, filterTo } = workspace;
    const [confirmation, setConfirmation] = useState<Row[]>([]);
    const [removing, setRemoving] = useState(false);
    const [error, setError] = useState('');
    const checked = results.filter((r) => marked?.has(r.account.id));
    const all = !!results.length && checked.length === results.length;
    async function remove() {
        if (removing || !confirmation.length) return;
        setRemoving(true);
        try {
            await useAccountStore.getState().deleteAccounts(confirmation.map((r) => r.account.id));
            setConfirmation([]);
            filterTo('all');
            setMarked(null);
            showToast(t('common.success'), 'success');
        } catch (e) {
            setError(String(e));
        } finally {
            setRemoving(false);
        }
    }
    return (
        <div className="ag-line ag-bulk">
            <label className="ag-bar">
                <input
                    type="checkbox"
                    checked={all}
                    disabled={!results.length}
                    onChange={() => setMarked(new Set(all ? [] : results.map((r) => r.account.id)))}
                />
                {t('grid.selectResults')}
                <span className="ag-mut">
                    {t('grid.selected', { count: checked.length, total: results.length })}
                </span>
            </label>
            <div className="ag-bar">
                <ExportAccounts accounts={checked.map((r) => r.account)} batch />
                <button
                    className="ag-red ag-delete"
                    disabled={!checked.length}
                    onClick={() => {
                        setConfirmation(checked);
                        setError('');
                    }}
                >
                    <Trash2 size={14} />
                    {t('wb.remove')}
                </button>
            </div>
            {!!confirmation.length && (
                <Dialog title={t('wb.remove')} close={() => setConfirmation([])} busy={removing}>
                    <p>{t('wb.removeHint')}</p>
                    <div className="ag-block ag-transfer-list">
                        {confirmation.map((r) => (
                            <bdi key={r.account.id}>{r.account.email}</bdi>
                        ))}
                    </div>
                    {error && (
                        <p role="alert" className="ag-red break-all">
                            {error}
                        </p>
                    )}
                    <div className="ag-modalactions">
                        <button disabled={removing} onClick={() => setConfirmation([])}>
                            {t('common.cancel')}
                        </button>
                        <button className="ag-danger" disabled={removing} onClick={remove}>
                            {t('grid.confirmDelete')}
                        </button>
                    </div>
                </Dialog>
            )}
        </div>
    );
}

export default function AccountGrid({ workspace }: { workspace: Workspace }) {
    const { t } = useTranslation();
    const {
        panel,
        rows,
        pool,
        client,
        target,
        currentId,
        selector,
        query,
        plan,
        filter,
        changeFilters,
        filterTo,
        showFirst,
        switching,
        loading,
        error,
        marked,
        setMarked,
        selectCard,
    } = workspace;
    const batch = marked !== null;
    const order = useAccountSort(rows, target, currentId, !!switching || loading);
    const captureSort = useSortMotion(panel, order.sort);
    const best = useMemo(
        () => recommend(pool.filter((row) => row.account.id !== currentId)),
        [pool, currentId],
    );
    const text = query.trim().toLowerCase();
    const results = order.ordered.filter(
        (r) =>
            (filter === 'all' || r.abnormal === (filter === 'abnormal')) &&
            (!plan || r.tier === plan) &&
            (!text ||
                [r.account.name, r.account.email, r.account.custom_label].some((v) =>
                    v?.toLowerCase().includes(text),
                )),
    );
    useEffect(() => {
        if (!batch) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape' && !e.defaultPrevented && !document.querySelector('dialog[open]'))
                setMarked(null);
        };
        window.addEventListener('keydown', onKey);
        return () => window.removeEventListener('keydown', onKey);
    }, [batch, setMarked]);

    return (
        <section className="ag-panel ag-clients" ref={panel}>
            <div className="ag-gridhead">
                <div className="ag-line ag-ptop">
                    <div className="ag-bar ag-collection-label">
                        <h2 className="ag-title">
                            <Monitor size={17} />
                            {t('wb.client')}
                        </h2>
                        <span
                            className="ag-dim"
                            title={!batch && target !== 'agy' ? t('grid.restartHint', { client }) : undefined}
                        >
                            {batch ? t('grid.batchHint') : t('grid.switchHint', { client })}
                        </span>
                    </div>
                    {selector}
                </div>
                <div className="ag-line ag-all-tools">
                    <Segments
                        label={t('wb.status')}
                        value={filter}
                        options={
                            [
                                ['all', t('wb.all') + ' ' + rows.length],
                                ['ok', t('wb.ok') + ' ' + pool.length],
                                ['abnormal', t('wb.abnormal') + ' ' + (rows.length - pool.length)],
                            ] as const
                        }
                        onChange={(value) => changeFilters(value, plan, query)}
                    />
                    <AccountSort
                        sort={order.sort}
                        disabled={!!switching}
                        onChange={(key) => {
                            showFirst();
                            captureSort(key);
                            order.choose(key);
                        }}
                    />
                    <div className="ag-bar ag-account-filters">
                        <select
                            value={plan}
                            title={plan.toUpperCase() || t('wb.plans')}
                            disabled={!!switching}
                            aria-label={t('wb.plans')}
                            onChange={(e) => changeFilters(filter, e.target.value, query)}
                        >
                            <option value="">{t('wb.plans')}</option>
                            {['enterprise', 'ultra', 'pro', 'plus', 'free'].map((tier) => (
                                <option key={tier} value={tier}>
                                    {tier.toUpperCase()}
                                </option>
                            ))}
                        </select>
                        <label className="ag-searchbox ag-grow">
                            <Search size={15} />
                            <input
                                type="search"
                                readOnly={!!switching}
                                value={query}
                                aria-label={t('wb.search')}
                                placeholder={t('wb.search')}
                                onChange={(e) => changeFilters(filter, plan, e.target.value)}
                                onKeyDown={(e) => {
                                    if (e.nativeEvent.isComposing || e.repeat || switching) return;
                                    if (e.key === 'Enter' && results.length === 1)
                                        void selectCard(results[0]);
                                    if (e.key === 'ArrowDown') {
                                        e.preventDefault();
                                        panel.current
                                            ?.querySelector<HTMLButtonElement>(
                                                '.ag-choice-hit:not(:disabled)',
                                            )
                                            ?.focus();
                                    }
                                }}
                            />
                        </label>
                        <button
                            className={batch ? 'ag-soft ag-batch' : 'ag-batch'}
                            disabled={!!switching}
                            aria-pressed={batch}
                            onClick={() => setMarked(batch ? null : new Set())}
                        >
                            {batch ? <X size={15} /> : <ListChecks size={16} />}
                            {t(batch ? 'grid.exitBatch' : 'grid.batch')}
                        </button>
                    </div>
                </div>
                {batch && <BulkActions results={results} workspace={workspace} />}
            </div>
            {results.length ? (
                <div className="ag-choice-grid">
                    {results.map((row) => (
                        <AccountCard
                            row={row}
                            key={row.account.id}
                            workspace={workspace}
                            order={order}
                            suggestion={
                                row === best.Gemini && order.sort.field !== 'priority'
                                    ? 'Gemini'
                                    : row === best.Claude ? 'Claude' : undefined
                            }
                        />
                    ))}
                </div>
            ) : (
                <div className="ag-empty">
                    <Users size={24} />
                    <p>
                        {!rows.length
                            ? error || t(loading ? 'common.loading' : 'wb.empty')
                            : t('wb.noMatches')}
                    </p>
                    {!!rows.length && <button onClick={() => filterTo('all')}>{t('grid.clear')}</button>}
                    {!rows.length && !!error && (
                        <button onClick={() => useAccountStore.getState().fetchAccounts()}>
                            {t('common.retry')}
                        </button>
                    )}
                </div>
            )}
        </section>
    );
}
