import { useTranslation } from 'react-i18next';
import { useLocation } from 'react-router-dom';
import { useState } from 'react';
import { Search, Trash2, ChevronLeft, ChevronRight } from 'lucide-react';
import { Identity, Quota, useWorkspace } from '../components/accounts/AccountWorkspace';
import AccountTransfer from '../components/accounts/AccountTransfer';
import { Dialog, Segments } from '../components/layout/Workbench';
import { models } from '../utils/accountOverview';
import { showToast } from '../components/common/ToastContainer';
import { useAccountStore } from '../stores/useAccountStore';

type Filter = 'all' | 'ok' | 'abnormal';
const pageSize = 6;
export default function Accounts() {
    const { t } = useTranslation();
    const { state } = useLocation();
    const { rows, pool, header, open, dialog, loading, error } = useWorkspace();
    const [filter, setFilter] = useState<Filter>(state?.filter === 'abnormal' ? 'abnormal' : 'all');
    const [search, setSearch] = useState('');
    const [tier, setTier] = useState('');
    const [page, setPage] = useState(0);
    const [selected, setSelected] = useState(new Set<string>());
    const [confirm, setConfirm] = useState(false);
    const [deleting, setDeleting] = useState(false);
    const [failure, setFailure] = useState('');
    const remove = useAccountStore((s) => s.deleteAccounts);
    const counts = { all: rows.length, ok: pool.length, abnormal: rows.length - pool.length };
    const query = search.trim().toLowerCase();
    const matches = rows.filter(
        (r) =>
            (filter === 'all' || r.abnormal === (filter === 'abnormal')) &&
            (!tier || tier === r.tier) &&
            [r.account.name, r.account.email, r.account.custom_label].some((v) =>
                v?.toLowerCase().includes(query),
            ),
    );
    const pages = Math.max(1, Math.ceil(matches.length / pageSize));
    const current = Math.min(page, pages - 1);
    const visible = matches.slice(pageSize * current, pageSize * (current + 1));
    const chosen = rows.filter((r) => selected.has(r.account.id));
    function reset() {
        setPage(0);
        setSelected(new Set());
    }
    function toggle(ids: string[], checked: boolean) {
        const next = new Set(selected);
        for (const id of ids) {
            if (checked) next.add(id);
            else next.delete(id);
        }
        setSelected(next);
    }
    async function submit() {
        setDeleting(true);
        try {
            await remove(chosen.map((r) => r.account.id));
            reset();
            setConfirm(false);
            showToast(t('common.success'), 'success');
        } catch (e) {
            setFailure(String(e));
        } finally {
            setDeleting(false);
        }
    }
    return (
        <div className="ag-stage ag-ui">
            {header(
                t('nav.accounts'),
                t('wb.total', { count: rows.length }),
                <AccountTransfer selectedIds={selected} />,
            )}
            <section className="ag-panel">
                <div className="ag-line ag-ptop">
                    <Segments<Filter>
                        label={t('wb.status')}
                        value={filter}
                        options={(['all', 'ok', 'abnormal'] as const).map((f) => [
                            f,
                            t('wb.' + f) + ' ' + counts[f],
                        ])}
                        onChange={(key) => {
                            setFilter(key);
                            reset();
                        }}
                    />
                    <div className="ag-bar ag-grow ag-wrap">
                        <select
                            value={tier}
                            aria-label={t('wb.plans')}
                            onChange={(e) => {
                                setTier(e.target.value);
                                reset();
                            }}
                        >
                            <option value="">{t('wb.plans')}</option>
                            {['enterprise', 'ultra', 'pro', 'plus', 'free'].map((plan) => (
                                <option key={plan} value={plan}>
                                    {plan.toUpperCase()}
                                </option>
                            ))}
                        </select>
                        <label className="ag-searchbox ag-grow">
                            <Search size={15} />
                            <input
                                type="search"
                                value={search}
                                aria-label={t('wb.search')}
                                placeholder={t('wb.search')}
                                onChange={(e) => {
                                    setSearch(e.target.value);
                                    reset();
                                }}
                            />
                        </label>
                    </div>
                </div>
                {matches.length ? (
                    <>
                        <div className="ag-accountline ag-labels">
                            <label className="ag-accountcell">
                                <input
                                    type="checkbox"
                                    aria-label={t('wb.selectPage')}
                                    checked={visible.every((r) => selected.has(r.account.id))}
                                    onChange={(e) =>
                                        toggle(
                                            visible.map((r) => r.account.id),
                                            e.target.checked,
                                        )
                                    }
                                />
                                {t('wb.account')}
                            </label>
                            <span>{t('wb.status')}</span>
                            <span>Gemini · 5H</span>
                            <span>Claude · 5H</span>
                            <span>{t('wb.operations')}</span>
                        </div>
                        {visible.map((row) => (
                            <div className="ag-accountline" key={row.account.id}>
                                <div className="ag-accountcell">
                                    <input
                                        type="checkbox"
                                        aria-label={row.account.email}
                                        checked={selected.has(row.account.id)}
                                        onChange={(e) => toggle([row.account.id], e.target.checked)}
                                    />
                                    <Identity row={row} onClick={() => open('detail', row)} />
                                </div>
                                <div className="ag-status">
                                    <span className={row.abnormal ? 'ag-pill ag-warn' : 'ag-pill ag-good'}>
                                        <i className={row.abnormal ? 'ag-dot ag-wait' : 'ag-dot ag-on'} />
                                        {t(row.abnormal ? 'wb.abnormal' : 'wb.ok')}
                                    </span>
                                </div>
                                {models.map((model) => (
                                    <Quota key={model} row={row} model={model} />
                                ))}
                                <button
                                    className="ag-link ag-small"
                                    onClick={() => open(row.abnormal ? 'resolve' : 'detail', row)}
                                >
                                    {t(row.abnormal ? 'wb.handle' : 'wb.detail')}
                                </button>
                            </div>
                        ))}
                        <div className="ag-line ag-footline">
                            <span className="ag-dim" aria-live="polite">
                                {t('wb.total', { count: matches.length })}
                            </span>
                            {!!chosen.length && (
                                <button
                                    className="ag-red ag-smallbtn"
                                    onClick={() => {
                                        setFailure('');
                                        setConfirm(true);
                                    }}
                                >
                                    <Trash2 size={14} />
                                    {t('wb.remove')} ({chosen.length})
                                </button>
                            )}
                            <div className="ag-bar">
                                <button
                                    className="ag-smallbtn"
                                    title={t('wb.prev')}
                                    disabled={!current}
                                    onClick={() => setPage(current - 1)}
                                >
                                    <ChevronLeft size={14} />
                                </button>
                                {current + 1} / {pages}
                                <button
                                    className="ag-smallbtn"
                                    title={t('wb.next')}
                                    disabled={current + 1 === pages}
                                    onClick={() => setPage(current + 1)}
                                >
                                    <ChevronRight size={14} />
                                </button>
                            </div>
                        </div>
                    </>
                ) : (
                    <div className="ag-empty ag-ruled">
                        {!rows.length
                            ? error || t(loading ? 'common.loading' : 'wb.empty')
                            : t('wb.noMatches')}
                        {!!rows.length && (
                            <button
                                onClick={() => {
                                    setFilter('all');
                                    setSearch('');
                                    setTier('');
                                    reset();
                                }}
                            >
                                {t('wb.seeAll')}
                            </button>
                        )}
                    </div>
                )}
            </section>
            {dialog}
            {confirm && (
                <Dialog title={t('wb.remove')} close={() => setConfirm(false)} busy={deleting}>
                    <p>{t('wb.removeHint')}</p>
                    <div className="ag-block">
                        {chosen.map((r) => (
                            <p key={r.account.id}>{r.account.email}</p>
                        ))}
                    </div>
                    {failure && (
                        <p role="alert" className="ag-red">
                            {failure}
                        </p>
                    )}
                    <div className="ag-modalactions">
                        <button disabled={deleting} onClick={() => setConfirm(false)}>
                            {t('common.cancel')}
                        </button>
                        <button className="ag-danger" disabled={deleting || !chosen.length} onClick={submit}>
                            {t('common.delete')}
                        </button>
                    </div>
                </Dialog>
            )}
        </div>
    );
}
