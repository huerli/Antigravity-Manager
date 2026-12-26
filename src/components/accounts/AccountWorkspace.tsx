import { useEffect, useState, useMemo, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { RefreshCw, CodeXml, Blocks, Laptop, Terminal, ChevronRight, Plus } from 'lucide-react';
import { useAccountStore } from '../../stores/useAccountStore';
import { describeAccount, pct, type Row, type Model } from '../../utils/accountOverview';
import {
    extractAccountDisplayName,
    resolveActiveClientAccount,
    resolveInitialClientTarget,
    type ClientTarget,
} from '../../utils/dashboardGreeting';
import { isTauri } from '../../utils/env';
import { Dialog, Segments } from '../layout/Workbench';
import { showToast } from '../common/ToastContainer';
import AddAccountDialog from './AddAccountDialog';
import AccountDetailsDialog from './AccountDetailsDialog';
import DeviceFingerprintDialog from './DeviceFingerprintDialog';

export function Identity({ row, current, onClick }: { row: Row; current?: boolean; onClick?: () => void }) {
    const { t } = useTranslation();
    const { account, tier } = row;
    const name = extractAccountDisplayName(account) || account.email;
    const colors = ['#6370ec', '#db8b47', '#2ca791', '#995cd2', '#4180cd'];
    const content = (
        <>
            <span
                className="ag-avatar"
                style={{ '--av': colors[(name.charCodeAt(0) || 0) % colors.length] } as CSSProperties}
            >
                {name.slice(0, 1).toUpperCase()}
            </span>
            <span className="ag-usertext">
                <span className="ag-name">
                    {name}
                    <span className="ag-tier">{tier.toUpperCase()}</span>
                    {current && <span className="ag-pill ag-blue">{t('wb.current')}</span>}
                </span>
                <span className="ag-email">{account.email}</span>
                {account.custom_label && <span className="ag-dim break-all">{account.custom_label}</span>}
            </span>
        </>
    );
    return onClick ? (
        <button className="ag-identity" onClick={onClick}>
            {content}
        </button>
    ) : (
        <div className="ag-identity ag-bar">{content}</div>
    );
}

export function Quota({
    row,
    model,
    recommended,
}: {
    row: Row;
    model: Model;
    recommended?: boolean;
}) {
    const { t } = useTranslation();
    const value = row[model]['5h']?.percentage ?? null;
    return (
        <div className="ag-quota">
            <div className="ag-pair">
                <b>{pct(value)}</b>
                <span className="ag-mobilelabel">{model} 5H</span>
                {recommended && (
                    <span className={model === 'Gemini' ? 'ag-rec' : 'ag-rec ag-ora'}>{t('wb.suggest')}</span>
                )}
            </div>
            <span className="ag-meter">
                <i
                    style={{
                        background: model === 'Gemini' ? 'var(--blue)' : 'var(--coral)',
                        width: (value ?? 0) + '%',
                    }}
                />
            </span>
        </div>
    );
}

type Action = 'detail' | 'switch' | 'pick' | 'quota' | 'device' | 'add' | 'label';
type Selection = { action: Action; id?: string };
const clients = ['classic', 'ide', 'agy', 'acp'] as const;
export function useWorkspace() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const store = useAccountStore();
    const {
        accounts,
        activeClients,
        currentAccount,
        fetchAccounts,
        fetchActiveClients,
        fetchCurrentAccount,
    } = store;
    const [choice, setChoice] = useState<ClientTarget>();
    const target = choice ?? resolveInitialClientTarget(activeClients);
    const [selection, setSelection] = useState<Selection>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    const [label, setLabel] = useState('');
    const rows = useMemo(() => accounts.map(describeAccount), [accounts]);
    const pool = useMemo(() => rows.filter((row) => !row.abnormal), [rows]);
    const active = (client: ClientTarget) =>
        resolveActiveClientAccount(client, accounts, activeClients, currentAccount)?.id;
    const current = rows.find((r) => r.account.id === active(target));
    const choices = pool.filter((r) => r !== current);
    const row = rows.find((r) => r.account.id === selection?.id);
    const names = { classic: t('wb.classic'), ide: 'IDE', agy: 'CLI', acp: t('wb.plugin') };
    const icons = { classic: Laptop, ide: CodeXml, agy: Terminal, acp: Blocks };
    const selector = (
        <Segments
            label={t('wb.client')}
            value={target}
            options={clients.map((c) => {
                const Icon = icons[c];
                return [
                    c,
                    <>
                        <Icon size={14} />
                        {names[c]}
                    </>,
                ] as const;
            })}
            onChange={setChoice}
        />
    );
    useEffect(() => {
        void fetchAccounts();
        void fetchCurrentAccount();
        const refresh = () => {
            if (!document.hidden) void fetchActiveClients();
        };
        if (!isTauri()) return;
        const id = setInterval(refresh, 60000);
        window.addEventListener('focus', refresh);
        return () => {
            clearInterval(id);
            window.removeEventListener('focus', refresh);
        };
    }, [fetchAccounts, fetchCurrentAccount, fetchActiveClients]);
    function open(action: Action, selected?: Row) {
        setError('');
        setLabel(selected?.account.custom_label ?? '');
        setSelection({ action, id: selected?.account.id });
    }
    function close() {
        setSelection(undefined);
        setError('');
    }
    async function run(fn: () => Promise<unknown>) {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
            await fn();
            close();
            showToast(t('common.success'), 'success');
        } catch (e) {
            if (selection) setError(String(e));
            else showToast(String(e), 'error');
        } finally {
            setBusy(false);
        }
    }
    async function refresh() {
        setBusy(true);
        try {
            const stats = await store.refreshAllQuotas();
            showToast(
                t('wb.refreshResult', { ok: stats.success, failed: stats.failed }),
                stats.failed ? 'warning' : 'success',
            );
        } catch (e) {
            showToast(String(e), 'error');
        } finally {
            setBusy(false);
        }
    }
    function header(title: string, subtitle: string, extra?: ReactNode) {
        return (
            <div className="ag-head">
                <div className="ag-bar">
                    <h1>{title}</h1>
                    <span className="ag-dim">{subtitle}</span>
                </div>
                <div className="ag-bar ag-actions ag-wrap">
                    {extra}
                    <button
                        disabled={busy || store.loading || !rows.length}
                        title={t('wb.refresh')}
                        onClick={refresh}
                    >
                        <RefreshCw size={15} className={busy ? 'ag-spin' : ''} />
                        <span className="ag-compactlabel">{t('wb.refresh')}</span>
                    </button>
                    <button className="ag-main" onClick={() => open('add')}>
                        <Plus size={15} />
                        {t('accounts.add_account')}
                    </button>
                </div>
            </div>
        );
    }
    const all = (
        <button
            className="ag-link"
            onClick={() => {
                close();
                navigate('/accounts');
            }}
        >
            {t('wb.seeAll')}
            <ChevronRight size={14} />
        </button>
    );
    const action = selection?.action;
    const failure = error && (
        <p role="alert" className="ag-red break-all">
            {error}
        </p>
    );
    const dialog =
        action === 'add' ? (
            <AddAccountDialog onClose={close} onViewQuota={(id) => setSelection({ action: 'quota', id })} />
        ) : action === 'pick' ? (
            <Dialog title={names[target] + ' · ' + t('wb.pick')} close={close}>
                <div className="ag-line ag-dim">
                    {t('wb.available')}
                    <span>Gemini / Claude · 5H</span>
                </div>
                <div>
                    {choices.map((r) => (
                        <div className="ag-entry" key={r.account.id}>
                            <Identity row={r} onClick={() => open('quota', r)} />
                            <button onClick={() => open('switch', r)}>
                                {pct(r.Gemini['5h']?.percentage ?? null)} / {pct(r.Claude['5h']?.percentage ?? null)}
                                <ChevronRight size={14} />
                            </button>
                        </div>
                    ))}
                </div>
                {all}
            </Dialog>
        ) : !row ? null : action === 'quota' ? (
            <AccountDetailsDialog key={row.account.id} row={row} onClose={close} />
        ) : action === 'device' ? (
            <DeviceFingerprintDialog account={row.account} onClose={close} />
        ) : action === 'label' ? (
            <Dialog title={t('wb.tag')} close={close} busy={busy}>
                <input aria-label={t('wb.tag')} value={label} onChange={(e) => setLabel(e.target.value)} />
                {failure}
                <button
                    className="ag-main"
                    disabled={busy}
                    onClick={() => run(() => store.updateAccountLabel(row.account.id, label.trim()))}
                >
                    {t('common.save')}
                </button>
            </Dialog>
        ) : action === 'switch' ? (
            <Dialog title={t('wb.change')} close={close} busy={busy}>
                <fieldset disabled={busy}>{selector}</fieldset>
                <p>{t('wb.switchHint', { client: names[target] })}</p>
                <div className="ag-block">
                    <Identity row={row} current={row === current} />
                </div>
                {failure}
                <div className="ag-modalactions">
                    <button disabled={busy} onClick={close}>
                        {t('common.cancel')}
                    </button>
                    <button
                        className="ag-main"
                        disabled={busy || row.abnormal || row === current}
                        onClick={() => run(() => store.switchAccount(row.account.id, target))}
                    >
                        {t('wb.confirm')}
                    </button>
                </div>
            </Dialog>
        ) : (
            <Dialog title={t('wb.details')} close={close}>
                <div className="ag-line">
                    <Identity row={row} />
                    <button className={row.abnormal ? 'ag-warn' : 'ag-soft'} onClick={() => open('quota', row)}>
                        {t(row.abnormal ? 'wb.handle' : 'accounts.details.title')}
                    </button>
                </div>
                <div className="ag-line">
                    <span className="ag-mut">{t('wb.client')}</span>
                    {clients
                        .filter((c) => active(c) === row.account.id)
                        .map((c) => names[c])
                        .join(' / ') || t('wb.unbound')}
                </div>
                <fieldset className="ag-bar ag-wrap">
                    {!row.abnormal && (
                        <button className="ag-main" onClick={() => open('switch', row)}>
                            {t('wb.change')}
                        </button>
                    )}
                    <button onClick={() => open('label', row)}>{t('wb.tag')}</button>
                    {isTauri() && <button onClick={() => open('device', row)}>{t('wb.device')}</button>}
                </fieldset>
            </Dialog>
        );
    return {
        rows,
        pool,
        current,
        choices,
        selector,
        open,
        header,
        dialog,
        all,
        client: names[target],
        loading: store.loading,
        error: store.error,
    };
}
