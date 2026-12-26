import { create } from 'zustand';
import { Account, ActiveClientsStatus, ModelPriorities } from '../types/account';
import * as accountService from '../services/accountService';
import {
    sanitizeAccountForCache,
    sanitizeAccountsForCache,
} from '../utils/accountCacheSanitize';

interface AccountState {
    accounts: Account[];
    currentAccount: Account | null;
    activeClients: ActiveClientsStatus;
    loading: boolean;
    error: string | null;

    // A failed refresh records the snapshot timestamp. A newer snapshot clears the warning.
    quotaRequests: Record<string, { pending?: boolean; failedAt?: number; timeout?: boolean }>;
    accountListFailed: boolean;

    // Actions
    fetchAccounts: (silent?: boolean) => Promise<void>;
    fetchCurrentAccount: () => Promise<void>;
    fetchActiveClients: () => Promise<void>;
    deleteAccounts: (accountIds: string[]) => Promise<void>;
    switchAccount: (accountId: string, targetIde?: string) => Promise<void>;
    refreshQuota: (accountId: string) => Promise<void>;
    refreshAllQuotas: () => Promise<accountService.RefreshStats>;
    batchImportAccounts: (entries: accountService.ImportAccountEntry[]) => Promise<accountService.BatchImportResult>;
    toggleProxyStatus: (accountId: string, enable: boolean, reason?: string) => Promise<void>;
    updateAccountLabel: (accountId: string, label: string) => Promise<void>;
    updateAccountPriority: (accountId: string, priority: number, modelPriorities?: ModelPriorities) => Promise<void>;
}

const ACCOUNTS_CACHE_KEY = 'antigravity_accounts_cache';
const CURRENT_ACCOUNT_CACHE_KEY = 'antigravity_current_account_cache';
const ACTIVE_CLIENTS_CACHE_KEY = 'antigravity_active_clients_cache';

const getInitialAccounts = (): Account[] => {
    try {
        const saved = localStorage.getItem(ACCOUNTS_CACHE_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            if (Array.isArray(parsed) && parsed.length > 0) {
                return sanitizeAccountsForCache(parsed);
            }
        }
    } catch (_) {}
    return [];
};

const getInitialCurrentAccount = (): Account | null => {
    try {
        const saved = localStorage.getItem(CURRENT_ACCOUNT_CACHE_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            if (parsed && typeof parsed === 'object') {
                return sanitizeAccountForCache(parsed);
            }
        }
    } catch (_) {}
    return null;
};

const getInitialActiveClients = (): ActiveClientsStatus => {
    try {
        const saved = localStorage.getItem(ACTIVE_CLIENTS_CACHE_KEY);
        if (saved) {
            const parsed = JSON.parse(saved);
            if (parsed && typeof parsed === 'object') {
                return parsed;
            }
        }
    } catch (_) {}
    return {};
};

// Coalesce concurrent getActiveClientsStatus IPC calls (e.g. parallel fetchAccounts +
// fetchCurrentAccount + focus refresh) so macOS Keychain probes are never fanned out concurrently.
let activeClientsInFlight: Promise<ActiveClientsStatus> | null = null;

function getActiveClientsStatusDeduped(): Promise<ActiveClientsStatus> {
    if (!activeClientsInFlight) {
        activeClientsInFlight = accountService
            .getActiveClientsStatus()
            .finally(() => {
                activeClientsInFlight = null;
            });
    }
    return activeClientsInFlight;
}

export const useAccountStore = create<AccountState>((set, get) => ({
    accounts: getInitialAccounts(),
    quotaRequests: {},
    accountListFailed: false,
    currentAccount: getInitialCurrentAccount(),
    activeClients: getInitialActiveClients(),
    loading: false,
    error: null,

    fetchAccounts: async (silent = false) => {
        if (!silent) {
            set({ loading: true, error: null });
        }
        try {
            console.log('[Store] Fetching accounts...');
            const [accounts, activeClients] = await Promise.all([
                accountService.listAccounts(),
                getActiveClientsStatusDeduped().catch(() => ({} as ActiveClientsStatus))
            ]);
            try {
                localStorage.setItem(ACCOUNTS_CACHE_KEY, JSON.stringify(sanitizeAccountsForCache(accounts)));
                localStorage.setItem(ACTIVE_CLIENTS_CACHE_KEY, JSON.stringify(activeClients));
            } catch (_) {}
            const quotaRequests: AccountState['quotaRequests'] = {};
            const previous = get().quotaRequests;
            for (const { id, quota } of accounts) {
                const request = previous[id];
                if (request?.pending || (request?.failedAt !== undefined && (quota?.last_updated ?? 0) <= request.failedAt)) {
                    quotaRequests[id] = request;
                }
            }
            set({ accounts, activeClients, quotaRequests, accountListFailed: false, ...(silent ? {} : { loading: false }) });
        } catch (error) {
            set({ accountListFailed: true });
            if (!silent) {
                set({ error: String(error), loading: false });
            }
        }
    },

    fetchCurrentAccount: async () => {
        set({ loading: true, error: null });
        try {
            const [account, activeClients] = await Promise.all([
                accountService.getCurrentAccount(),
                getActiveClientsStatusDeduped().catch(() => ({} as ActiveClientsStatus))
            ]);
            try {
                if (account) {
                    localStorage.setItem(CURRENT_ACCOUNT_CACHE_KEY, JSON.stringify(sanitizeAccountForCache(account)));
                } else {
                    localStorage.removeItem(CURRENT_ACCOUNT_CACHE_KEY);
                }
                localStorage.setItem(ACTIVE_CLIENTS_CACHE_KEY, JSON.stringify(activeClients));
            } catch (_) {}
            set({ currentAccount: account, activeClients, loading: false });
        } catch (error) {
            set({ error: String(error), loading: false });
        }
    },

    fetchActiveClients: async () => {
        try {
            const activeClients = await getActiveClientsStatusDeduped();
            set({ activeClients });
        } catch (error) {
            console.error('[Store] Fetch active clients failed:', error);
        }
    },

    deleteAccounts: async (accountIds: string[]) => {
        set({ loading: true, error: null });
        try {
            await accountService.deleteAccounts(accountIds);
            await Promise.all([
                get().fetchAccounts(),
                get().fetchCurrentAccount()
            ]);
            set({ loading: false });
        } catch (error) {
            set({ error: String(error), loading: false });
            throw error;
        }
    },

    switchAccount: async (accountId: string, targetIde?: string) => {
        set({ loading: true, error: null });
        try {
            await accountService.switchAccount(accountId, targetIde);
            await Promise.all([
                get().fetchCurrentAccount(),
                get().fetchActiveClients(),
            ]);
            set({ loading: false });
        } catch (error) {
            set({ error: String(error), loading: false });
            throw error;
        }
    },

    refreshQuota: async (accountId) => {
        if (get().quotaRequests[accountId]?.pending) return;
        const snapshot = get().accounts.find(a => a.id === accountId)?.quota?.last_updated ?? 0;
        set(s => ({ quotaRequests: { ...s.quotaRequests, [accountId]: { ...s.quotaRequests[accountId], pending: true } } }));
        try {
            const quota = await accountService.fetchAccountQuota(accountId);
            set(s => ({
                accounts: s.accounts.map(a => a.id === accountId ? { ...a, quota } : a),
            }));
            await get().fetchAccounts(true);
            set(s => {
                const quotaRequests = { ...s.quotaRequests };
                delete quotaRequests[accountId];
                return { quotaRequests };
            });
        } catch (error) {
            // A rejected refresh can also have changed the account's suspension status.
            const timeout = /timed?\s*out|超时|逾時/i.test(String(error));
            set(s => ({ quotaRequests: { ...s.quotaRequests, [accountId]: { failedAt: snapshot, timeout } } }));
            await get().fetchAccounts(true);
        }
    },

    refreshAllQuotas: async () => {
        set({ loading: true, error: null });
        try {
            const stats = await accountService.refreshAllQuotas();
            await get().fetchAccounts();
            set({ loading: false });
            return stats;
        } catch (error) {
            set({ error: String(error), loading: false });
            throw error;
        }
    },

    batchImportAccounts: async (entries: accountService.ImportAccountEntry[]) => {
        set({ loading: true, error: null });
        try {
            const res = await accountService.batchImportAccounts(entries);
            await get().fetchAccounts();
            set({ loading: false });
            return res;
        } catch (error) {
            set({ error: String(error), loading: false });
            throw error;
        }
    },

    toggleProxyStatus: async (accountId: string, enable: boolean, reason?: string) => {
        try {
            await accountService.toggleProxyStatus(accountId, enable, reason);
            await get().fetchAccounts();
        } catch (error) {
            console.error('[AccountStore] Toggle proxy status failed:', error);
            throw error;
        }
    },

    updateAccountPriority: async (accountId, priority, modelPriorities) => {
        await accountService.updateAccountPriority(accountId, priority, modelPriorities);
        const cleanModelPriorities =
            modelPriorities !== undefined
                ? Object.fromEntries(
                      Object.entries(modelPriorities)
                          .filter(
                              ([k, v]) =>
                                  k.trim().length > 0 &&
                                  typeof v === 'number' &&
                                  Number.isInteger(v) &&
                                  v >= 1 &&
                                  v <= 100
                          )
                          .map(([k, v]) => [k.trim().toLowerCase(), v as number])
                  )
                : undefined;
        set(state => ({
            accounts: state.accounts.map(account =>
                account.id === accountId
                    ? {
                          ...account,
                          priority,
                          ...(cleanModelPriorities !== undefined
                              ? {
                                    model_priorities:
                                        Object.keys(cleanModelPriorities).length > 0
                                            ? cleanModelPriorities
                                            : undefined,
                                }
                              : {}),
                      }
                    : account
            ),
            currentAccount:
                state.currentAccount?.id === accountId
                    ? {
                          ...state.currentAccount,
                          priority,
                          ...(cleanModelPriorities !== undefined
                              ? {
                                    model_priorities:
                                        Object.keys(cleanModelPriorities).length > 0
                                            ? cleanModelPriorities
                                            : undefined,
                                }
                              : {}),
                      }
                    : state.currentAccount,
        }));
    },

    updateAccountLabel: async (accountId: string, label: string) => {
        try {
            await accountService.updateAccountLabel(accountId, label);
            // 乐观更新本地状态
            const { accounts } = get();
            const updatedAccounts = accounts.map(acc =>
                acc.id === accountId ? { ...acc, custom_label: label || undefined } : acc
            );
            set({ accounts: updatedAccounts });
        } catch (error) {
            console.error('[AccountStore] Update label failed:', error);
            throw error;
        }
    },
}));
