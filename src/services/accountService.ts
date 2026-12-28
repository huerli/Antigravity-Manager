import { isTauri } from '../utils/env';
import i18n from '../i18n';
import { Account, ActiveClientsStatus, DeviceProfile, DeviceProfileVersion, QuotaData, ImportAccountEntry, BatchImportResult, ModelPriorities } from '../types/account';
export type { ImportAccountEntry, BatchImportResult };
import { request as invoke } from '../utils/request';
import { normalizeModelPrioritiesPayload } from '../utils/modelPriority';

export async function updateAccountPriority(
    accountId: string,
    priority: number,
    modelPriorities?: ModelPriorities
): Promise<void> {
    if (!Number.isInteger(priority) || priority < 1 || priority > 100) {
        throw new Error(i18n.t('accounts.priority_invalid'));
    }
    const normalizedModelPriorities: Record<string, number> | undefined =
        modelPriorities !== undefined
            ? normalizeModelPrioritiesPayload(
                  modelPriorities,
                  i18n.t('accounts.priority_invalid'),
                  key =>
                      i18n.t('accounts.priority_key_invalid', {
                          defaultValue: 'Invalid model priority key: {{key}}',
                          key,
                      })
              )
            : undefined;
    await invoke('update_account_priority', {
        accountId,
        priority,
        ...(normalizedModelPriorities !== undefined
            ? { modelPriorities: normalizedModelPriorities }
            : {}),
    });
}

export async function listAccounts(): Promise<Account[]> {
    const response = await invoke<any>('list_accounts');
    // 如果返回的是对象格式 { accounts: [...] }, 则取其 accounts 属性
    if (response && typeof response === 'object' && Array.isArray(response.accounts)) {
        return response.accounts;
    }
    if (Array.isArray(response)) {
        return response;
    }
    return [];
}

export async function getCurrentAccount(): Promise<Account | null> {
    return await invoke('get_current_account');
}

export async function getActiveClientsStatus(): Promise<ActiveClientsStatus> {
    const res = await invoke<ActiveClientsStatus>('get_active_clients_status');
    return res || {};
}

export interface AddAccountProxyOptions {
    proxyId?: string;
    strictProxy?: boolean;
}

function buildProxyInvokeArgs(proxyOptions?: AddAccountProxyOptions): Record<string, any> {
    const args: Record<string, any> = {};
    if (proxyOptions?.proxyId) {
        args.proxyId = proxyOptions.proxyId;
    }
    if (proxyOptions?.strictProxy !== undefined) {
        args.strictProxy = proxyOptions.strictProxy;
    }
    return args;
}

export async function addAccount(
    email: string,
    refreshToken: string,
    proxyOptions?: AddAccountProxyOptions
): Promise<Account> {
    return await invoke('add_account', {
        email,
        refreshToken,
        ...buildProxyInvokeArgs(proxyOptions),
    });
}

export async function deleteAccounts(accountIds: string[]): Promise<void> {
    return await invoke('delete_accounts', { accountIds });
}

export async function switchAccount(accountId: string, targetIde?: string): Promise<void> {
    return await invoke('switch_account', { accountId, targetIde });
}

export async function fetchAccountQuota(accountId: string): Promise<QuotaData> {
    return await invoke('fetch_account_quota', { accountId });
}

export interface RefreshStats {
    total: number;
    success: number;
    failed: number;
    details: string[];
}

export async function refreshAllQuotas(): Promise<RefreshStats> {
    return await invoke('refresh_all_quotas');
}

export type WarmupResult =
    | { status: 'submitted' | 'cooldown'; count: number }
    | { status: 'no_accounts' | 'not_needed' | 'busy' };

export async function warmUpAllAccounts(): Promise<WarmupResult> {
    return invoke('warm_up_all_accounts');
}

export async function openAccountLink(url: string): Promise<void> {
    if (isTauri()) return invoke('open_account_link', { url });
    window.open(url, '_blank', 'noopener,noreferrer');
}

// OAuth
export async function completeOAuthLogin(): Promise<Account> {
    return await invoke('complete_oauth_login');
}

export async function cancelOAuthLogin(): Promise<void> {
    return await invoke('cancel_oauth_login');
}

export async function prepareOAuthUrl(
    oauthClientKey?: string,
    proxyOptions?: AddAccountProxyOptions
): Promise<string> {
    const args = {
        ...(oauthClientKey ? { oauthClientKey } : {}),
        ...buildProxyInvokeArgs(proxyOptions),
    };
    const res = await invoke<any>('prepare_oauth_url', Object.keys(args).length > 0 ? args : undefined);
    const url = typeof res === 'string' ? res : res?.url;
    return url || '';
}

// 导入
export async function batchImportAccounts(entries: ImportAccountEntry[]): Promise<BatchImportResult> {
    return await invoke<BatchImportResult>('batch_import_accounts', { entries });
}

export async function importFromDb(targetIde?: string): Promise<Account[]> {
    const res = await invoke<any>('import_from_db', { targetIde });
    if (Array.isArray(res)) return res;
    return res ? [res] : [];
}

export async function importFromCustomDb(path: string): Promise<Account> {
    return await invoke('import_custom_db', { path });
}

export async function toggleProxyStatus(accountId: string, enable: boolean, reason?: string): Promise<void> {
    return await invoke('toggle_proxy_status', { accountId, enable, reason });
}

// 设备指纹相关
export interface DeviceProfilesResponse {
    current_storage?: Partial<DeviceProfile> | null;
    storage_status?: 'complete' | 'partial' | 'empty' | 'missing' | 'unreadable' | 'invalid';
    bound_profile?: DeviceProfile | null;
    history?: DeviceProfileVersion[];
    baseline?: DeviceProfile | null;
}

export async function getDeviceProfiles(accountId: string): Promise<DeviceProfilesResponse> {
    return await invoke('get_device_profiles', { accountId });
}

export async function restoreDeviceVersion(accountId: string, versionId: string): Promise<DeviceProfile> {
    return await invoke('restore_device_version', { accountId, versionId });
}

export async function deleteDeviceVersion(accountId: string, versionId: string): Promise<void> {
    return await invoke('delete_device_version', { accountId, versionId });
}

export async function openDeviceFolder(): Promise<void> {
    return await invoke('open_device_folder');
}

export async function previewGenerateProfile(): Promise<DeviceProfile> {
    return await invoke('preview_generate_profile');
}

export async function bindDeviceProfileWithProfile(accountId: string, profile: DeviceProfile): Promise<DeviceProfile> {
    return await invoke('bind_device_profile_with_profile', { accountId, profile });
}

// 导出账号相关
export interface ExportAccountItem {
    email: string;
    refresh_token: string;
}

export interface ExportAccountsResponse {
    accounts: ExportAccountItem[];
}

export async function exportAccounts(accountIds: string[], signal?: AbortSignal): Promise<ExportAccountsResponse> {
    return await invoke('export_accounts', { accountIds }, signal);
}

// 自定义标签相关
export async function updateAccountLabel(accountId: string, label: string): Promise<void> {
    return await invoke('update_account_label', { accountId, label });
}
