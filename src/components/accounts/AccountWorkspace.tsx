import { useEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
    Blocks,
    CodeXml,
    Fingerprint,
    Flame,
    Laptop,
    LoaderCircle,
    Plus,
    RefreshCw,
    Tag,
    Terminal,
} from 'lucide-react';
import { useAccountStore } from '../../stores/useAccountStore';
import { describeAccount, type Row } from '../../utils/accountOverview';
import { CLIENT_ORDER, resolveActiveClientAccount, type ClientTarget } from '../../utils/dashboardGreeting';
import { isTauri } from '../../utils/env';
import { Dialog } from '../layout/Workbench';
import { UpdateBadge } from '../UpdateNotification';
import { showToast } from '../common/ToastContainer';
import AddAccountDialog from './AddAccountDialog';
import AccountTransfer from './AccountTransfer';
import AccountDetailsDialog from './AccountDetailsDialog';
import CopyCredentials from './CopyCredentials';
import DeviceFingerprintDialog from './DeviceFingerprintDialog';
import { dashboardView, rememberView } from './dashboardView';
import { useSegmentMotion } from './useSegmentMotion';

type Selection = { action: 'add' | 'warmup' } | { action: 'quota' | 'device' | 'label'; id: string };
type Filter = 'all' | 'ok' | 'abnormal';
type Failure = { id: string; message: string };

const icons = { classic: Laptop, ide: CodeXml, agy: Terminal, acp: Blocks };

export function useWorkspace() {
    const { t, i18n } = useTranslation();
    const store = useAccountStore();
    const {
        accounts,
        activeClients,
        currentAccount,
        switching,
        warming,
        fetchAccounts,
        fetchActiveClients,
        fetchCurrentAccount,
    } = store;
    const panel = useRef<HTMLElement>(null);
    const [choice, setChoice] = useState(dashboardView.client);
    const [selection, setSelection] = useState<Selection>();
    const [failures, setFailures] = useState<Partial<Record<ClientTarget, Failure>>>({});
    const [refreshing, setRefreshing] = useState(false);
    const [filter, setFilter] = useState<Filter>('all');
    const [query, setQuery] = useState('');
    const [plan, setPlan] = useState('');
    // Null means a card switches clients. An empty set means batch mode with no selection.
    const [marked, setMarked] = useState<Set<string> | null>(null);
    const rows = useMemo(() => accounts.map(describeAccount), [accounts]);
    const pool = useMemo(() => rows.filter((r) => !r.abnormal), [rows]);
    const names = { classic: t('wb.classic'), ide: 'IDE', agy: 'CLI', acp: t('wb.plugin') };
    const target = switching?.client ?? choice;
    const captureClient = useSegmentMotion(panel, target, '.ag-client-marker');
    const active = (client: ClientTarget) =>
        resolveActiveClientAccount(client, accounts, activeClients, currentAccount);
    const currentId = active(target)?.id;
    const row = selection && 'id' in selection ? rows.find((r) => r.account.id === selection.id) : undefined;
    const busy = refreshing || warming || !!switching || store.loading || !rows.length;
    const warmupLabel = t(warming ? 'warmup.checking' : 'warmup.title');

    useEffect(() => {
        void fetchAccounts();
        void fetchCurrentAccount();
        const refresh = () => {
            if (!document.hidden) void fetchActiveClients();
        };
        const timer = window.setInterval(refresh, 60000);
        window.addEventListener('focus', refresh);
        return () => {
            window.clearInterval(timer);
            window.removeEventListener('focus', refresh);
        };
    }, [fetchAccounts, fetchCurrentAccount, fetchActiveClients]);

    function showFirst() {
        const element = panel.current;
        if (element && element.getBoundingClientRect().top < 0) element.scrollIntoView({ block: 'start' });
    }
    function changeFilters(status: Filter, tier: string, search: string) {
        if (switching) return;
        setFilter(status);
        setPlan(tier);
        setQuery(search);
        if (marked) setMarked(new Set());
        showFirst();
    }
    function filterTo(status: Filter) {
        changeFilters(status, '', '');
        panel.current?.scrollIntoView({ block: 'start' });
    }
    function selectClient(client: ClientTarget) {
        if (marked || switching) return;
        if (client !== target) captureClient();
        rememberView({ client });
        setChoice(client);
        changeFilters('all', '', '');
    }
    async function selectCard(r: Row) {
        const id = r.account.id;
        if (marked) {
            setMarked((previous) => {
                const next = new Set(previous);
                if (next.has(id)) next.delete(id);
                else next.add(id);
                return next;
            });
            return;
        }
        if (r.abnormal || id === currentId || useAccountStore.getState().switching) return;
        setFailures((prev) => ({ ...prev, [target]: undefined }));
        try {
            await store.switchAccount(id, target);
        } catch (error) {
            setFailures((prev) => ({ ...prev, [target]: { id, message: String(error) } }));
        }
    }
    async function refresh() {
        setRefreshing(true);
        try {
            const stats = await store.refreshAllQuotas();
            showToast(
                t('wb.refreshResult', { ok: stats.success, failed: stats.failed }),
                stats.failed ? 'warning' : 'success',
            );
        } catch (error) {
            showToast(String(error), 'error');
        } finally {
            setRefreshing(false);
        }
    }
    function close() {
        setSelection(undefined);
    }
    async function warmUp() {
        if (busy) return;
        close();
        try {
            const result = await store.warmUpAllAccounts();
            switch (result.status) {
                case 'submitted':
                case 'cooldown':
                    showToast(t('warmup.' + result.status, { total: result.count }), 'info');
                    return;
                case 'no_accounts':
                case 'not_needed':
                case 'busy':
                    showToast(t('warmup.' + result.status), 'info');
                    return;
                default:
                    showToast(t('warmup.failed'), 'error');
            }
        } catch {
            showToast(t('warmup.failed'), 'error');
        }
    }
    function showDetails(id: string) {
        setSelection({ action: 'quota', id });
    }
    const stamp = rows.reduce((time, r) => Math.max(time, r.account.quota?.last_updated ?? 0), 0);
    const header = (
        <div className="ag-head">
            <div className="ag-bar ag-wrap">
                <h1>{t('nav.dashboard')}</h1>
                <UpdateBadge />
                {stamp > 0 && (
                    <span className="ag-dim">
                        {t('wb.updated', {
                            time: new Date(stamp * 1000).toLocaleTimeString(i18n.language, {
                                hour: '2-digit',
                                minute: '2-digit',
                            }),
                        })}
                    </span>
                )}
            </div>
            <div className="ag-bar ag-actions ag-wrap">
                {!marked && <AccountTransfer disabled={!!switching} />}
                <button
                    disabled={busy}
                    title={t('wb.refresh')}
                    aria-label={t('wb.refresh')}
                    onClick={refresh}
                >
                    <RefreshCw size={15} className={refreshing ? 'ag-spin' : ''} />
                    <span className="ag-compactlabel">{t('wb.refresh')}</span>
                </button>
                <button
                    disabled={busy}
                    title={!rows.length ? t('warmup.no_accounts') : warmupLabel}
                    aria-label={warmupLabel}
                    aria-busy={warming}
                    onClick={() => setSelection({ action: 'warmup' })}
                >
                    {warming ? <LoaderCircle size={15} className="ag-spin" /> : <Flame size={15} />}
                    <span className="ag-compactlabel">{warmupLabel}</span>
                </button>
                <button
                    className="ag-main"
                    disabled={!!switching}
                    onClick={() => setSelection({ action: 'add' })}
                >
                    <Plus size={15} />
                    {t('accounts.add_account')}
                </button>
            </div>
        </div>
    );
    const selector = (
        <div className="ag-seg ag-opener" role="group" aria-label={t('wb.client')}>
            {CLIENT_ORDER.map((client) => {
                const Icon = icons[client];
                return (
                    <button
                        key={client}
                        title={names[client] + ' · ' + (active(client)?.email || t('wb.unbound'))}
                        aria-pressed={target === client}
                        disabled={!!marked || !!switching}
                        onClick={() => selectClient(client)}
                    >
                        {target === client && <span aria-hidden="true" className="ag-client-marker" />}
                        <Icon size={14} />
                        {names[client]}
                    </button>
                );
            })}
        </div>
    );
    const dialog =
        selection?.action === 'warmup' ? (
            <Dialog
                title={t('warmup.title')}
                heading={
                    <h2 className="ag-bar">
                        <Flame size={18} color="var(--coral)" />
                        {t('warmup.title')}
                    </h2>
                }
                close={close}
            >
                <p>{t('warmup.scope')}</p>
                <div className="ag-notice">{t('warmup.cost')}</div>
                <div className="ag-modalactions">
                    <button onClick={close}>{t('common.cancel')}</button>
                    <button className="ag-main" disabled={busy} onClick={warmUp}>
                        {t('warmup.confirm')}
                    </button>
                </div>
            </Dialog>
        ) : selection?.action === 'add' ? (
            <AddAccountDialog onClose={close} onViewQuota={showDetails} />
        ) : !row ? null : selection?.action === 'quota' || selection?.action === 'device' ? (
            <>
                <AccountDetailsDialog key={row.account.id} row={row} onClose={close}>
                    <div className="ag-bar ag-wrap ag-detail-actions">
                        <button
                            className="ag-smallbtn"
                            onClick={() => setSelection({ action: 'label', id: row.account.id })}
                        >
                            <Tag size={14} />
                            {t('wb.tag')}
                        </button>
                        {isTauri() && (
                            <button
                                className="ag-smallbtn"
                                onClick={(event) => {
                                    event.currentTarget.focus({ preventScroll: true });
                                    setSelection({ action: 'device', id: row.account.id });
                                }}
                            >
                                <Fingerprint size={14} />
                                {t('wb.device')}
                            </button>
                        )}
                        <CopyCredentials accounts={[row.account]} />
                    </div>
                </AccountDetailsDialog>
                {selection.action === 'device' && (
                    <DeviceFingerprintDialog
                        key={row.account.id + '-device'}
                        account={row.account}
                        onClose={() => showDetails(row.account.id)}
                    />
                )}
            </>
        ) : (
            <LabelDialog row={row} close={close} />
        );
    return {
        header,
        selector,
        dialog,
        panel,
        rows,
        pool,
        target,
        client: names[target],
        currentId,
        switching,
        failure: marked ? undefined : failures[target],
        query,
        plan,
        filter,
        changeFilters,
        filterTo,
        showFirst,
        marked,
        setMarked,
        selectCard,
        showDetails,
        loading: store.loading,
        error: store.error,
    };
}

function LabelDialog({ row, close }: { row: Row; close: () => void }) {
    const { t } = useTranslation();
    const [label, setLabel] = useState(row.account.custom_label ?? '');
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState('');
    async function save() {
        if (busy) return;
        setBusy(true);
        setError('');
        try {
            await useAccountStore.getState().updateAccountLabel(row.account.id, label.trim());
            close();
            showToast(t('common.success'), 'success');
        } catch (e) {
            setError(String(e));
            setBusy(false);
        }
    }
    return (
        <Dialog title={t('wb.tag')} close={close} busy={busy}>
            <input
                aria-label={t('wb.tag')}
                value={label}
                disabled={busy}
                onChange={(e) => setLabel(e.target.value)}
                onKeyDown={(e) => {
                    if (e.key === 'Enter' && !e.nativeEvent.isComposing) void save();
                }}
            />
            {error && (
                <p role="alert" className="ag-red break-all">
                    {error}
                </p>
            )}
            <button className="ag-main" disabled={busy} onClick={save}>
                {t('common.save')}
            </button>
        </Dialog>
    );
}
