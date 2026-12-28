import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import {
    Check,
    CircleAlert,
    CircleCheck,
    CircleDashed,
    Copy,
    EqualNot,
    Eye,
    EyeOff,
    FileClock,
    Fingerprint,
    FolderOpen,
    History,
    Info,
    LoaderCircle,
    RefreshCw,
    RotateCcw,
    Trash2,
    WandSparkles,
} from 'lucide-react';
import type { Account, DeviceProfile, DeviceProfileVersion } from '../../types/account';
import {
    bindDeviceProfileWithProfile,
    deleteDeviceVersion,
    getDeviceProfiles,
    openDeviceFolder,
    previewGenerateProfile,
    restoreDeviceVersion,
    type DeviceProfilesResponse,
} from '../../services/accountService';
import { useAccountStore } from '../../stores/useAccountStore';
import { copyToClipboard } from '../../utils/clipboard';
import { Dialog } from '../layout/Workbench';
import './deviceFingerprint.css';

const fields = {
    machine_id: 'machineId',
    mac_machine_id: 'macMachineId',
    dev_device_id: 'devDeviceId',
    sqm_id: 'sqmId',
};
const keys = Object.keys(fields) as (keyof DeviceProfile)[];
const prefix = 'accounts.device_fingerprint_dialog';
type Preview =
    | { kind: 'new' | 'baseline'; profile: DeviceProfile }
    | { kind: 'version'; profile: DeviceProfile; version: DeviceProfileVersion };
type Action = 'folder' | 'create' | 'save' | 'remove';
type Tab = 'current' | 'history';

function shorten(value?: string) {
    if (!value || value.length <= 13) return value;
    const id = value.replace(/^auth0\|user_|^\{|\}$/g, '');
    return id.length > 12 ? id.slice(0, 6) + '…' + id.slice(-5) : id;
}

function Comparison({
    left,
    right,
    preview,
    full,
}: {
    left?: Partial<DeviceProfile> | null;
    right?: DeviceProfile | null;
    preview: boolean;
    full: boolean;
}) {
    const { t } = useTranslation();
    const [feedback, setFeedback] = useState<{ key: string; ok: boolean }>();
    const sequence = useRef(0);
    useEffect(() => {
        if (!feedback) return;
        const timer = window.setTimeout(() => setFeedback(undefined), 1500);
        return () => window.clearTimeout(timer);
    }, [feedback]);
    const from = t(prefix + (preview ? '.bound' : '.local'));
    const to = t(prefix + (preview ? '.preview' : '.binding'));
    function cell(label: string, name: string, value?: string, other?: string) {
        if (!value) return <span className="ag-dim">—</span>;
        const key = label + name;
        const result = feedback?.key === key ? feedback : undefined;
        const compact = shorten(value);
        // Distinct values can have identical prefixes and suffixes.
        const ambiguous = value !== other && compact === shorten(other);
        return (
            <button
                type="button"
                className="ag-flat ag-fp-copy"
                data-fp="copy"
                title={value}
                aria-label={t('common.copy') + ' · ' + label + ' ' + name}
                onClick={async () => {
                    const request = ++sequence.current;
                    const ok = await copyToClipboard(value);
                    if (sequence.current === request) setFeedback({ key, ok });
                }}
            >
                <code>{full || ambiguous ? value : compact}</code>
                {result ? (
                    result.ok ? (
                        <Check size={14} className="ag-fp-ok" />
                    ) : (
                        <CircleAlert size={14} className="ag-fp-error" />
                    )
                ) : (
                    <Copy size={13} />
                )}
            </button>
        );
    }
    return (
        <>
            <div className="ag-fp-table" role="table" aria-label={t(prefix + '.title')}>
                <div className="ag-fp-row ag-fp-cols" role="row">
                    <span role="columnheader">{t(prefix + '.field')}</span>
                    <span role="columnheader">{from}</span>
                    <span role="columnheader">{to}</span>
                </div>
                {keys.map((key) => {
                    const a = left?.[key],
                        b = right?.[key];
                    return (
                        <div className="ag-fp-row" role="row" key={key}>
                            <code role="rowheader">{fields[key]}</code>
                            <div role="cell">
                                <small>{from}</small>
                                {cell(from, fields[key], a, b)}
                            </div>
                            <div role="cell">
                                <small>{to}</small>
                                {a && a === b && !full ? (
                                    <span className="ag-fp-match">
                                        <Check size={14} />
                                        {t(prefix + (preview ? '.unchanged' : '.matches'))}
                                    </span>
                                ) : (
                                    cell(to, fields[key], b, a)
                                )}
                            </div>
                        </div>
                    );
                })}
            </div>
            <span className="ag-fp-sr" role="status">
                {feedback && t(feedback.ok ? 'common.copied' : 'common.copy_failed')}
            </span>
        </>
    );
}

function ProfileStatus({
    local,
    bound,
}: {
    local?: Partial<DeviceProfile> | null;
    bound?: DeviceProfile | null;
}) {
    const { t } = useTranslation('translation', { keyPrefix: prefix });
    if (!bound || !local)
        return (
            <span className="ag-fp-badge">
                <CircleDashed size={13} />
                {t(bound ? 'noLocal' : 'unbound')}
            </span>
        );
    const n = keys.filter((k) => local[k] && local[k] !== bound[k]).length;
    return n ? (
        <span className="ag-fp-badge different">
            <EqualNot size={13} />
            {t('different', { n })}
        </span>
    ) : (
        <span className="ag-fp-badge same">
            <CircleCheck size={13} />
            {t('same')}
        </span>
    );
}

export default function DeviceFingerprintDialog({
    account,
    onClose,
}: {
    account: Account;
    onClose: () => void;
}) {
    const { t: common, i18n } = useTranslation();
    const { t } = useTranslation('translation', { keyPrefix: prefix });
    const id = account.id;
    const [data, setData] = useState<DeviceProfilesResponse>();
    const [readError, setReadError] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [changed, setChanged] = useState(false);
    const [revision, setRevision] = useState(0);
    const [tab, setTab] = useState<Tab>('current');
    const [full, setFull] = useState(false);
    const [preview, setPreview] = useState<Preview>();
    const [deleting, setDeleting] = useState<string>();
    const [busy, setBusy] = useState<Action>();
    const [failure, setFailure] = useState<Action>();
    const locked = useRef(false);
    const body = useRef<HTMLDivElement>(null);
    const focus = useRef<string>('');
    const history = (data?.history ?? []).slice().sort((a, b) => b.created_at - a.created_at);
    // Restoring the baseline clears every history flag. Only old servers omit bound_profile.
    const bound =
        data?.bound_profile === undefined ? history.find((h) => h.is_current)?.profile : data.bound_profile;

    const local = data?.current_storage;
    const missing = keys.filter((key) => !local?.[key]);
    const available = keys.length - missing.length;
    // Older servers may omit storage_status. Count identifiers only on the local side.
    const issue = available ? (missing.length ? 'partial' : undefined) : data?.storage_status;
    const storageHint =
        issue && issue !== 'complete'
            ? t('storage.' + issue + 'Hint', {
                  fields: missing.map((key) => fields[key]).join(t('storage.separator')),
                  n: available,
              })
            : undefined;

    useEffect(() => {
        let stale = false;
        getDeviceProfiles(id)
            .then((result) => {
                if (stale) return;
                setData(result);
                setChanged(false);
                setRefreshing(false);
            })
            .catch(() => {
                if (stale) return;
                focus.current = 'retry';
                setData(undefined);
                setRefreshing(false);
                setReadError(true);
            });
        return () => {
            stale = true;
        };
    }, [id, revision]);

    useLayoutEffect(() => {
        const key = focus.current;
        const panel = body.current;
        if (!key || !panel) return;
        const control = panel.closest('dialog')?.querySelector<HTMLButtonElement>(`[data-fp="${key}"]`);
        if (control && !control.disabled) {
            control.focus({ preventScroll: true });
            focus.current = '';
        }
    });

    function reload(keepVisible = false) {
        if (keepVisible) setRefreshing(true);
        else setData(undefined);
        setFailure(undefined);
        setReadError(false);
        setRevision((n) => n + 1);
        focus.current = keepVisible ? 'reload' : tab;
    }
    function navigate(next: Tab, candidate?: Preview) {
        setTab(next);
        setPreview(candidate);
        setDeleting(undefined);
        setFailure(undefined);
        setFull(false);
        if (body.current) body.current.scrollTop = 0;
        focus.current = candidate ? 'back' : next;
    }
    function dismiss() {
        if (locked.current) return;
        if (deleting) {
            setDeleting(undefined);
            setFailure(undefined);
            focus.current = 'history';
        } else if (preview) {
            navigate(tab);
            if (preview.kind !== 'version') focus.current = preview.kind === 'new' ? 'create' : 'original';
        } else onClose();
    }
    async function run(action: Action, fn: () => Promise<void>) {
        if (locked.current) return;
        locked.current = true;
        setBusy(action);
        setFailure(undefined);
        try {
            await fn();
        } catch {
            setFailure(action);
            focus.current = action;
        } finally {
            locked.current = false;
            setBusy(undefined);
        }
    }
    function commit(action: 'save' | 'remove', write: () => Promise<unknown>) {
        void run(action, async () => {
            await write();
            setChanged(true);
            navigate(action === 'remove' ? 'history' : 'current');
            // A failed read after a successful write must only retry the read.
            reload();
            focus.current = action === 'remove' ? 'history' : 'current';
            void useAccountStore.getState().fetchAccounts(true);
        });
    }
    function save() {
        if (!preview) return;
        if (preview.kind === 'new') commit('save', () => bindDeviceProfileWithProfile(id, preview.profile));
        else {
            const version = preview.kind === 'version' ? preview.version.id : 'baseline';
            commit('save', () => restoreDeviceVersion(id, version));
        }
    }
    function stamp(v: DeviceProfileVersion) {
        return new Date(v.created_at * 1000).toLocaleString(i18n.language, {
            dateStyle: 'medium',
            timeStyle: 'short',
        });
    }
    function source(v: DeviceProfileVersion) {
        if (v.label === 'auto_generated') return t('auto');
        if (v.label === 'capture') return t('captured');
        if (v.label === 'generate' || v.label === 'generated') return t('manual');
        return v.label || t('saved');
    }
    const disabled = !!busy || refreshing;
    const spinner = <LoaderCircle className="ag-spin" size={15} />;
    const expand = (
        <button data-fp="expand" className="ag-link" aria-pressed={full} onClick={() => setFull(!full)}>
            {full ? <EyeOff size={15} /> : <Eye size={15} />}
            {t(full ? 'collapse' : 'expand')}
        </button>
    );
    const versions =
        tab !== 'history' || preview ? null : history.length === 0 ? (
            <div className="ag-fp-empty">
                <FileClock size={23} />
                {t('empty')}
            </div>
        ) : (
            history.map((v) => (
                <div className="ag-fp-version" key={v.id}>
                    <span className="ag-fp-symbol">
                        {v.is_current ? <Fingerprint size={17} /> : <History size={16} />}
                    </span>
                    <div className="ag-fp-name">
                        <div>
                            <b>{source(v)}</b>
                            {v.is_current && <span className="ag-fp-badge same">{t('bound')}</span>}
                        </div>
                        <time>{stamp(v)}</time>
                    </div>
                    <div className="ag-fp-buttons">
                        {v.is_current ? (
                            <button
                                className="ag-flat"
                                disabled={disabled}
                                onClick={() => navigate('current')}
                            >
                                <Eye size={14} />
                                {t('view')}
                            </button>
                        ) : deleting === v.id ? (
                            <>
                                <button
                                    data-fp="keep"
                                    className="ag-flat"
                                    disabled={disabled}
                                    onClick={dismiss}
                                >
                                    {common('common.cancel')}
                                </button>
                                <button
                                    data-fp="remove"
                                    className="ag-danger"
                                    disabled={disabled}
                                    onClick={() => commit('remove', () => deleteDeviceVersion(id, v.id))}
                                >
                                    {busy === 'remove' && spinner}
                                    {t('confirmDelete')}
                                </button>
                            </>
                        ) : (
                            <>
                                <button
                                    data-fp="restore"
                                    disabled={disabled}
                                    onClick={() =>
                                        navigate('history', {
                                            kind: 'version',
                                            profile: v.profile,
                                            version: v,
                                        })
                                    }
                                >
                                    <RotateCcw size={14} />
                                    {t('restore')}
                                </button>
                                <button
                                    data-fp="ask"
                                    className="ag-ico"
                                    disabled={disabled}
                                    title={t('delete')}
                                    aria-label={t('delete') + ' · ' + stamp(v)}
                                    onClick={() => {
                                        setDeleting(v.id);
                                        setFailure(undefined);
                                        focus.current = 'keep';
                                    }}
                                >
                                    <Trash2 size={15} />
                                </button>
                            </>
                        )}
                    </div>
                </div>
            ))
        );
    const tabs = (
        <div className="ag-fp-tabs">
            <div className="ag-seg" role="tablist" aria-label={t('title')}>
                {(['current', 'history'] as const).map((key) => (
                    <button
                        role="tab"
                        data-fp={key}
                        key={key}
                        aria-selected={tab === key}
                        tabIndex={tab === key ? 0 : -1}
                        disabled={disabled}
                        onClick={() => navigate(key)}
                        onKeyDown={(event) => {
                            if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
                                event.preventDefault();
                                navigate(key === 'current' ? 'history' : 'current');
                            }
                        }}
                    >
                        {t(key)}
                        {key === 'history' && <span className="ag-dim">{history.length}</span>}
                    </button>
                ))}
            </div>
            {tab === 'current' && (
                <div className="ag-fp-storage">
                    <div role="status">
                        {refreshing ? (
                            <span className="ag-fp-badge">{t('storage.reading')}</span>
                        ) : storageHint ? (
                            <span className={'ag-fp-badge ' + issue}>
                                <CircleDashed size={13} />
                                {t('storage.' + issue, { n: available, total: keys.length })}
                            </span>
                        ) : (
                            <ProfileStatus local={local} bound={bound} />
                        )}
                    </div>
                    <button
                        className="ag-fp-reload"
                        data-fp="reload"
                        disabled={disabled}
                        title={t('storage.reload')}
                        aria-label={t('storage.reload')}
                        onClick={() => reload(true)}
                    >
                        <RefreshCw size={14} className={refreshing ? 'ag-spin' : undefined} />
                    </button>
                </div>
            )}
        </div>
    );
    const isNew = preview?.kind === 'new';
    const note = preview
        ? isNew
            ? 'confirmNew'
            : 'confirmRestore'
        : !bound
          ? 'unboundHint'
          : !local
            ? 'noLocalHint'
            : 'hint';
    return (
        <Dialog
            title={t('title')}
            className="ag-fp"
            busy={!!busy}
            close={dismiss}
            heading={
                <div className="ag-fp-head">
                    <span className="ag-fp-symbol">
                        <Fingerprint size={22} />
                    </span>
                    <div>
                        <h2>{t('title')}</h2>
                        <bdi title={account.email}>{account.email}</bdi>
                    </div>
                </div>
            }
            actions={
                <button
                    className="ag-flat ag-fp-folder"
                    data-fp="folder"
                    disabled={disabled}
                    title={t('openFolder')}
                    aria-label={t('openFolder')}
                    onClick={() => void run('folder', openDeviceFolder)}
                >
                    {busy === 'folder' ? spinner : <FolderOpen size={15} />}
                    <span>{t('folder')}</span>
                </button>
            }
        >
            <div className="ag-fp-body" ref={body} data-preview={!!preview}>
                {readError ? (
                    <div className="ag-fp-empty" role="alert">
                        <CircleAlert size={23} />
                        <b>{t(changed ? 'refreshError' : 'readError')}</b>
                        <button data-fp="retry" disabled={disabled} onClick={() => reload()}>
                            <RefreshCw size={14} />
                            {common('common.retry')}
                        </button>
                    </div>
                ) : !data ? (
                    <div className="ag-fp-empty" role="status">
                        {spinner}
                        {common('common.loading')}
                    </div>
                ) : (
                    <>
                        {preview ? (
                            <div className="ag-fp-preview">
                                <div>
                                    <h3>
                                        {isNew ? <WandSparkles size={16} /> : <RotateCcw size={16} />}
                                        {t('previewTitle.' + preview.kind)}
                                    </h3>
                                    {preview.kind === 'version' && (
                                        <span>
                                            {source(preview.version)} · {stamp(preview.version)}
                                        </span>
                                    )}
                                </div>
                                {expand}
                            </div>
                        ) : (
                            tabs
                        )}
                        {tab === 'history' && !preview ? (
                            <div role="tabpanel" aria-label={t('history')}>
                                {versions}
                            </div>
                        ) : (
                            <>
                                {!preview && storageHint && (
                                    <p className="ag-fp-storage-hint" role="status">
                                        <Info size={14} />
                                        {storageHint}
                                    </p>
                                )}
                                <Comparison
                                    left={preview ? bound : local}
                                    right={preview ? preview.profile : bound}
                                    preview={!!preview}
                                    full={full}
                                />
                                <div className="ag-fp-note">
                                    {(preview || !storageHint) && (
                                        <p>
                                            <Info size={14} />
                                            {t(note)}
                                        </p>
                                    )}
                                    {!preview && !data.baseline && (
                                        <span className="ag-fp-missing">{t('noBaseline')}</span>
                                    )}
                                    {!preview && expand}
                                </div>
                            </>
                        )}
                    </>
                )}
            </div>
            {failure && (
                <div role="alert" className="ag-fp-error ag-fp-message">
                    {t('failure.' + failure)}
                </div>
            )}
            {data && (tab === 'current' || preview) && (
                <footer className="ag-fp-footer">
                    {preview ? (
                        <>
                            <button data-fp="back" disabled={disabled} onClick={dismiss}>
                                {common('common.cancel')}
                            </button>
                            <button className="ag-main" data-fp="save" disabled={disabled} onClick={save}>
                                {busy === 'save' ? spinner : <Check size={15} />}
                                {t(isNew ? 'bind' : 'confirm')}
                            </button>
                        </>
                    ) : (
                        <>
                            <button
                                data-fp="original"
                                disabled={!data.baseline || disabled}
                                onClick={() =>
                                    data.baseline &&
                                    navigate('current', { kind: 'baseline', profile: data.baseline })
                                }
                            >
                                <RotateCcw size={15} />
                                {t('original')}
                            </button>
                            <button
                                className="ag-main"
                                data-fp="create"
                                disabled={disabled}
                                onClick={() =>
                                    void run('create', async () =>
                                        navigate('current', {
                                            kind: 'new',
                                            profile: await previewGenerateProfile(),
                                        }),
                                    )
                                }
                            >
                                {busy === 'create' ? spinner : <WandSparkles size={15} />}
                                {t('create')}
                            </button>
                        </>
                    )}
                </footer>
            )}
        </Dialog>
    );
}
