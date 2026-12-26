import { useState, useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { Upload, Download } from 'lucide-react';
import { useAccountStore } from '../../stores/useAccountStore';
import { useConfigStore } from '../../stores/useConfigStore';
import { isTauri } from '../../utils/env';
import { request as invoke } from '../../utils/request';
import { exportAccounts } from '../../services/accountService';
import { Account, ImportAccountEntry } from '../../types/account';
import { showToast } from '../common/ToastContainer';
export default function AccountTransfer({ selectedIds }: { selectedIds: Set<string> }) {
    const { t } = useTranslation();
    const { accounts, batchImportAccounts } = useAccountStore();
    const { config } = useConfigStore();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const [importProgress, setImportProgress] = useState<{
        current: number;
        total: number;
        success: number;
        failed: number;
        current_email?: string;
    } | null>(null);

    // [NEW #3726] 监听后端批量导入流式进度事件
    useEffect(() => {
        if (!isTauri()) return;
        let disposed = false;
        const unlistenPromise = import('@tauri-apps/api/event').then(({ listen }) =>
            listen<{
                current: number;
                total: number;
                success: number;
                failed: number;
                current_email?: string;
            }>('accounts://import-progress', (event) => {
                if (disposed) return;
                setImportProgress(event.payload);
            }),
        );
        return () => {
            disposed = true;
            void unlistenPromise.then((fn) => fn()).catch(() => {});
        };
    }, []);
    const exportAccountsToJson = async (accountsToExport: Account[]) => {
        try {
            if (accountsToExport.length === 0) {
                showToast(t('dashboard.toast.export_no_accounts'), 'warning');
                return;
            }

            // 1. Get export data from API (contains refresh_token)
            const accountIds = accountsToExport.map((acc) => acc.id);
            const response = await exportAccounts(accountIds);

            if (!response.accounts || response.accounts.length === 0) {
                showToast(t('dashboard.toast.export_no_accounts'), 'warning');
                return;
            }

            const exportData = response.accounts;
            const content = JSON.stringify(exportData, null, 2);
            const fileName = `antigravity_accounts_${new Date().toISOString().split('T')[0]}.json`;

            // 2. Determine Path & Export
            if (isTauri()) {
                let path: string | null = null;
                const { join } = await import('@tauri-apps/api/path');

                if (config?.default_export_path) {
                    // Use default path
                    path = await join(config.default_export_path, fileName);
                } else {
                    // Use Native Dialog
                    const { save } = await import('@tauri-apps/plugin-dialog');
                    path = await save({
                        filters: [
                            {
                                name: 'JSON',
                                extensions: ['json'],
                            },
                        ],
                        defaultPath: fileName,
                    });
                }

                if (!path) return; // Cancelled

                // 3. Write File
                await invoke('save_text_file', { path, content });
                showToast(`${t('common.success')} ${path}`, 'success');
            } else {
                // Web 模式：使用浏览器下载
                const blob = new Blob([content], { type: 'application/json' });
                const url = URL.createObjectURL(blob);
                const a = document.createElement('a');
                a.href = url;
                a.download = fileName;
                document.body.appendChild(a);
                a.click();
                document.body.removeChild(a);
                URL.revokeObjectURL(url);
                showToast(t('dashboard.toast.export_success', { path: fileName }), 'success');
            }
        } catch (error: any) {
            console.error('Export failed:', error);
            showToast(`${t('common.error')}: ${error}`, 'error');
        }
    };

    const handleExport = () => {
        const idsToExport = selectedIds.size > 0 ? Array.from(selectedIds) : accounts.map((a) => a.id);

        const accountsToExport = accounts.filter((a) => idsToExport.includes(a.id));
        exportAccountsToJson(accountsToExport);
    };

    const parseImportEntries = (content: string): ImportAccountEntry[] => {
        let raw: any;
        try {
            raw = JSON.parse(content);
        } catch {
            return [];
        }

        const list: any[] = [];
        if (Array.isArray(raw)) {
            list.push(...raw);
        } else if (raw && typeof raw === 'object') {
            if (Array.isArray(raw.accounts)) {
                list.push(...raw.accounts);
            } else if (raw.accounts && typeof raw.accounts === 'object') {
                list.push(...Object.values(raw.accounts));
            } else {
                list.push(...Object.values(raw));
            }
        }

        const results: ImportAccountEntry[] = [];
        for (const item of list) {
            if (!item || typeof item !== 'object') continue;
            const email = item.email || item.name || '';
            const refreshToken =
                item.refresh_token ||
                (item.token && typeof item.token === 'object' ? item.token.refresh_token : '') ||
                '';
            if (refreshToken && typeof refreshToken === 'string' && refreshToken.startsWith('1//')) {
                results.push({ email, refresh_token: refreshToken });
            }
        }
        return results;
    };

    const processImportData = async (content: string, sourcePath?: string) => {
        const validEntries = parseImportEntries(content);
        if (validEntries.length === 0) {
            showToast(t('accounts.import_invalid_format'), 'error');
            return;
        }

        // [FIX #3726] 如果是通过本地文件路径导入，自动创建 <filepath>-backup 备份，确保失败随时可重新导入
        if (sourcePath && isTauri()) {
            try {
                const backupPath = `${sourcePath}-backup`;
                await invoke('save_text_file', { path: backupPath, content });
                console.log(`[Import] Created backup at ${backupPath}`);
            } catch (err) {
                console.warn('[Import] Failed to create source file backup:', err);
            }
        }

        setImportProgress({
            current: 0,
            total: validEntries.length,
            success: 0,
            failed: 0,
        });

        try {
            const result = await batchImportAccounts(validEntries);
            if (result.failed === 0) {
                showToast(t('accounts.import_success', { count: result.success }), 'success');
            } else if (result.success > 0) {
                showToast(
                    t('accounts.import_partial', {
                        success: result.success,
                        fail: result.failed,
                    }),
                    'warning',
                );
            } else {
                showToast(
                    t('accounts.import_fail', { error: result.errors[0] || 'All accounts failed to import' }),
                    'error',
                );
            }
        } catch (error) {
            console.error('Batch import failed:', error);
            showToast(t('accounts.import_fail', { error: String(error) }), 'error');
        } finally {
            setImportProgress(null);
        }
    };

    const handleImportJson = async () => {
        if (isTauri()) {
            try {
                const { open } = await import('@tauri-apps/plugin-dialog');
                const selected = await open({
                    multiple: false,
                    filters: [
                        {
                            name: 'JSON',
                            extensions: ['json'],
                        },
                    ],
                });
                if (!selected || typeof selected !== 'string') return;

                const content: string = await invoke('read_text_file', {
                    path: selected,
                });
                await processImportData(content, selected);
            } catch (error) {
                console.error('Import failed:', error);
                showToast(t('accounts.import_fail', { error: String(error) }), 'error');
            }
        } else {
            // Web 模式: 触发隐藏的 file input
            fileInputRef.current?.click();
        }
    };

    const handleFileChange = async (event: React.ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        if (!file) return;

        try {
            const content = await file.text();
            await processImportData(content);
        } catch (error) {
            console.error('Import failed:', error);
            showToast(t('accounts.import_fail', { error: String(error) }), 'error');
        } finally {
            // 重置 input,允许重复选择同一文件
            event.target.value = '';
        }
    };
    return (
        <>
            <input hidden type="file" accept=".json" ref={fileInputRef} onChange={handleFileChange} />
            <button
                className="ag-ico"
                title={t('wb.import')}
                disabled={!!importProgress}
                onClick={handleImportJson}
            >
                <Upload size={15} />
            </button>
            {importProgress && (
                <span role="status">
                    {importProgress.current}/{importProgress.total}
                </span>
            )}
            <button
                className="ag-ico"
                title={t('wb.export')}
                disabled={!accounts.length}
                onClick={handleExport}
            >
                <Download size={15} />
            </button>
        </>
    );
}
