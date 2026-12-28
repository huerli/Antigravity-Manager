import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Upload, Download } from 'lucide-react';
import { useAccountStore } from '../../stores/useAccountStore';
import { useConfigStore } from '../../stores/useConfigStore';
import { isTauri } from '../../utils/env';
import { request as invoke } from '../../utils/request';
import { exportAccounts } from '../../services/accountService';
import {
    getAccountTier,
    type Account,
    type BatchImportProgress,
    type ImportAccountEntry,
} from '../../types/account';
import { showToast } from '../common/ToastContainer';
import { Dialog } from '../layout/Workbench';
import CopyCredentials from './CopyCredentials';

const filters = [{ name: 'JSON', extensions: ['json'] }];

async function saveExport(ids: string[]) {
    const fileName = 'antigravity_accounts_' + new Date().toISOString().split('T')[0] + '.json';
    let path: string | null = null;
    if (isTauri()) {
        const dir = useConfigStore.getState().config?.default_export_path;
        path = dir
            ? await (await import('@tauri-apps/api/path')).join(dir, fileName)
            : await (await import('@tauri-apps/plugin-dialog')).save({ filters, defaultPath: fileName });
        if (!path) return;
    }
    const result = await exportAccounts(ids);
    if (!result.accounts?.length) return null;
    const content = JSON.stringify(result.accounts, null, 2);
    if (path) {
        await invoke('save_text_file', { path, content });
        return path;
    }
    const link = document.createElement('a');
    link.download = fileName;
    link.href = URL.createObjectURL(new Blob([content], { type: 'application/json' }));
    try {
        document.body.appendChild(link);
        link.click();
    } finally {
        link.remove();
        URL.revokeObjectURL(link.href);
    }
    return fileName;
}

export function ExportAccounts({
    accounts,
    batch = false,
    disabled = false,
}: {
    accounts: Account[];
    batch?: boolean;
    disabled?: boolean;
}) {
    const { t } = useTranslation();
    const [preview, setPreview] = useState<Account[]>([]);
    const [busy, setBusy] = useState(false);
    const [copying, setCopying] = useState(false);
    const title = batch ? t('grid.exportSelected', { count: accounts.length }) : t('wb.export');
    function close() {
        setPreview([]);
        setCopying(false);
    }
    async function confirm() {
        if (busy || copying || !preview.length) return;
        setBusy(true);
        try {
            const path = await saveExport(preview.map((a) => a.id));
            if (path === null) showToast(t('dashboard.toast.export_no_accounts'), 'warning');
            if (path) showToast(t('dashboard.toast.export_success', { path }), 'success');
            setPreview([]);
        } catch (error) {
            showToast(String(error), 'error');
        } finally {
            setBusy(false);
        }
    }
    return (
        <>
            <button
                title={title}
                aria-label={title}
                disabled={disabled || busy || !accounts.length}
                onClick={() => setPreview(accounts)}
            >
                <Download size={15} />
                {batch ? title : <span className="ag-compactlabel">{t('common.export')}</span>}
            </button>
            {!!preview.length && (
                <Dialog
                    title={batch ? t('grid.exportSelected', { count: preview.length }) : t('wb.export')}
                    close={close}
                    busy={busy}
                >
                    {!batch && <p>{t('wb.total', { count: preview.length })}</p>}
                    <div className="ag-block ag-transfer-list">
                        {preview.map((a) => (
                            <div className="ag-line" key={a.id}>
                                <bdi>{a.email}</bdi>
                                <span className="ag-tier">{getAccountTier(a).toUpperCase()}</span>
                            </div>
                        ))}
                    </div>
                    <p className="ag-notice">{t(batch ? 'credentials.warning' : 'grid.exportWarning')}</p>
                    <div className="ag-modalactions ag-wrap">
                        <button disabled={busy} onClick={close}>
                            {t('common.cancel')}
                        </button>
                        {batch && (
                            <CopyCredentials accounts={preview} batch disabled={busy} onCopying={setCopying} />
                        )}
                        <button className="ag-main" disabled={busy || copying} onClick={confirm}>
                            {t('common.export')}
                        </button>
                    </div>
                </Dialog>
            )}
        </>
    );
}

type ImportPreview = {
    entries: ImportAccountEntry[];
    name: string;
    source?: { path: string; content: string };
};

function parseImportEntries(content: string) {
    let raw;
    try {
        raw = JSON.parse(content);
    } catch {
        return [];
    }
    if (!raw || typeof raw !== 'object') return [];
    const container = raw.accounts && typeof raw.accounts === 'object' ? raw.accounts : raw;
    const entries: ImportAccountEntry[] = [];
    for (const item of Object.values(container)) {
        if (!item || typeof item !== 'object') continue;
        const entry = item as {
            email?: unknown;
            name?: unknown;
            token?: { refresh_token?: unknown };
            refresh_token?: unknown;
        };
        const token = entry.refresh_token || entry.token?.refresh_token;
        const email = entry.email || entry.name;
        if (typeof token === 'string' && token.startsWith('1//')) {
            entries.push({ email: typeof email === 'string' ? email : '', refresh_token: token });
        }
    }
    return entries;
}

export default function AccountTransfer({ disabled }: { disabled: boolean }) {
    const { t } = useTranslation();
    const accounts = useAccountStore((s) => s.accounts);
    const input = useRef<HTMLInputElement>(null);
    const [preview, setPreview] = useState<ImportPreview>();
    const [progress, setProgress] = useState<BatchImportProgress>();
    const [reading, setReading] = useState(false);

    async function read(file?: File) {
        if (!file && !isTauri()) return input.current?.click();
        if (reading) return;
        setReading(true);
        try {
            const path = file
                ? undefined
                : await (await import('@tauri-apps/plugin-dialog')).open({ multiple: false, filters });
            if (!file && !path) return;
            const content = file ? await file.text() : await invoke<string>('read_text_file', { path });
            const entries = parseImportEntries(content);
            if (!entries.length) return showToast(t('accounts.import_invalid_format'), 'error');
            setPreview({
                entries,
                name: file?.name || path?.split(/[\\/]/).pop() || '',
                source: path ? { path, content } : undefined,
            });
        } catch (error) {
            showToast(t('accounts.import_fail', { error: String(error) }), 'error');
        } finally {
            setReading(false);
        }
    }

    async function confirm() {
        if (!preview || progress) return;
        const { entries, source } = preview;
        setProgress({ current: 0, total: entries.length, success: 0, failed: 0 });
        let unlisten: (() => void) | undefined;
        try {
            if (source) {
                // Preserve the original file for retry only after the user confirms.
                await invoke('save_text_file', {
                    path: source.path + '-backup',
                    content: source.content,
                }).catch((error) => console.warn('Could not back up import file', error));
                const { listen } = await import('@tauri-apps/api/event');
                unlisten = await listen<BatchImportProgress>('accounts://import-progress', (event) =>
                    setProgress(event.payload),
                ).catch(() => undefined);
            }
            const result = await useAccountStore.getState().batchImportAccounts(entries);
            if (!result.failed) showToast(t('accounts.import_success', { count: result.success }), 'success');
            else if (result.success)
                showToast(
                    t('accounts.import_partial', { success: result.success, fail: result.failed }),
                    'warning',
                );
            else
                showToast(
                    t('accounts.import_fail', { error: result.errors[0] || t('common.error') }),
                    'error',
                );
        } catch (error) {
            showToast(t('accounts.import_fail', { error: String(error) }), 'error');
        } finally {
            unlisten?.();
            setProgress(undefined);
            setPreview(undefined);
        }
    }
    return (
        <>
            <input
                hidden
                type="file"
                accept=".json"
                ref={input}
                onChange={(event) => {
                    const file = event.target.files?.[0];
                    event.target.value = '';
                    if (file) void read(file);
                }}
            />
            <button
                title={t('wb.import')}
                aria-label={t('wb.import')}
                disabled={disabled || reading || !!progress}
                onClick={() => void read()}
            >
                <Upload size={15} />
                <span className="ag-compactlabel">{t('common.import')}</span>
            </button>
            <ExportAccounts accounts={accounts} disabled={disabled || reading || !!progress} />
            {preview && (
                <Dialog title={t('wb.import')} close={() => setPreview(undefined)} busy={!!progress}>
                    <p className="break-all">
                        <bdi>{preview.name}</bdi> · {t('wb.total', { count: preview.entries.length })}
                    </p>
                    <div className="ag-block ag-transfer-list">
                        {preview.entries.map(({ email }, i) => (
                            <bdi key={i}>{email?.includes('@') ? email : '#' + (i + 1)}</bdi>
                        ))}
                    </div>
                    <div className="ag-modalactions">
                        {progress && (
                            <span role="status">
                                {progress.current}/{progress.total}
                            </span>
                        )}
                        <button disabled={!!progress} onClick={() => setPreview(undefined)}>
                            {t('common.cancel')}
                        </button>
                        <button disabled={!!progress} className="ag-main" onClick={confirm}>
                            {t('common.import')}
                        </button>
                    </div>
                </Dialog>
            )}
        </>
    );
}
