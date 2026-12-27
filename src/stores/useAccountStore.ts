import { create } from 'zustand';
import type { ClientTarget } from '../utils/dashboardGreeting';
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
    switching?: { id: string; client: ClientTarget };
    loading: boolean;
    warming: boolean;
    error: string | null;

    // A failed refresh records the snapshot timestamp. A newer snapshot clears the warning.
    quotaRequests: Record<string, { pending?: boolean; failedAt?: number; timeout?: boolean }>;
    accountListFailed: boolean;

    // Actions
    fetchAccounts: (silent?: boolean) => Promise<void>;
    fetchCurrentAccount: () => Promise<void>;
    fetchActiveClients: () => Promise<void>;
    deleteAccounts: (accountIds: string[]) => Promise<void>;
    switchAccount: (accountId: string, targetIde: ClientTarget) => Promise<void>;
    refreshQuota: (accountId: string) => Promise<void>;
    refreshAllQuotas: () => Promise<accountService.RefreshStats>;
    warmUpAllAccounts: () => Promise<accountService.WarmupResult>;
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

// Share one probe across list, current-account and focus refreshes. A successful
// switch invalidates reads started before the client wrote its new binding.
let activeClientsInFlight: Promise<void> | undefined;
let bindingRevision = 0;

function cacheClients(status: ActiveClientsStatus) {
    try {
        localStorage.setItem(ACTIVE_CLIENTS_CACHE_KEY, JSON.stringify(status));
    } catch (_) {}
}

export const useAccountStore = create<AccountState>((set, get) => ({
    accounts: getInitialAccounts(),
    quotaRequests: {},
    accountListFailed: false,
    currentAccount: getInitialCurrentAccount(),
    activeClients: getInitialActiveClients(),
    loading: false,
    warming: false,
    error: null,

    fetchAccounts: async (silent = false) => {
        if (!silent) {
            set({ loading: true, error: null });
        }
        try {
            console.log('[Store] Fetching accounts...');
            const [accounts] = await Promise.all([
                accountService.listAccounts(),
                get().fetchActiveClients(),
            ]);
            try {
                localStorage.setItem(ACCOUNTS_CACHE_KEY, JSON.stringify(sanitizeAccountsForCache(accounts)));
            } catch (_) {}
            const quotaRequests: AccountState['quotaRequests'] = {};
            const previous = get().quotaRequests;
            for (const { id, quota } of accounts) {
                const request = previous[id];
                if (request?.pending || (request?.failedAt !== undefined && (quota?.last_updated ?? 0) <= request.failedAt)) {
                    quotaRequests[id] = request;
                }
            }
            set({ accounts, quotaRequests, accountListFailed: false, ...(silent ? {} : { loading: false }) });
        } catch (error) {
            set({ accountListFailed: true });
            if (!silent) {
                set({ error: String(error), loading: false });
            }
        }
    },

    fetchCurrentAccount: async () => {
        const revision = bindingRevision;
        set({ loading: true, error: null });
        try {
            const [account] = await Promise.all([
                accountService.getCurrentAccount(),
                get().fetchActiveClients(),
            ]);
            if (revision !== bindingRevision) return;
            try {
                if (account) {
                    localStorage.setItem(CURRENT_ACCOUNT_CACHE_KEY, JSON.stringify(sanitizeAccountForCache(account)));
                } else {
                    localStorage.removeItem(CURRENT_ACCOUNT_CACHE_KEY);
                }
            } catch (_) {}
            set({ currentAccount: account, loading: false });
        } catch (error) {
            if (revision === bindingRevision) set({ error: String(error), loading: false });
        }
    },

    fetchActiveClients: () => {
        if (activeClientsInFlight) return activeClientsInFlight;
        const revision = bindingRevision;
        const pending = accountService.getActiveClientsStatus()
            .then(activeClients => {
                if (revision !== bindingRevision) return;
                cacheClients(activeClients);
                set({ activeClients });
            })
            .catch(error => {
                // A transient probe failure must not erase the last confirmed bindings.
                console.error('[Store] Fetch active clients failed:', error);
            })
            .finally(() => {
                if (activeClientsInFlight === pending) activeClientsInFlight = undefined;
            });
        activeClientsInFlight = pending;
        return pending;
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

    switchAccount: async (id, client) => {
        if (get().switching) return;
        set({ switching: { id, client } });
        try {
            await accountService.switchAccount(id, client);
            bindingRevision++;
            activeClientsInFlight = undefined;
            const { accounts, activeClients } = get();
            const confirmed = {
                ...activeClients,
                [client + '_account_id']: id,
                [client + '_email']: accounts.find(a => a.id === id)?.email,
            };
            cacheClients(confirmed);
            set({ activeClients: confirmed });
            await get().fetchCurrentAccount();
        } catch (error) {
            // The CLI may have accepted a write before a verification or file
            // error. Discard older probes and show the actual login on retry.
            if (client === 'agy') {
                bindingRevision++;
                activeClientsInFlight = undefined;
                await get().fetchCurrentAccount();
            }
            throw error;
        } finally {
            set({ switching: undefined });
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

    warmUpAllAccounts: async () => {
        if (get().warming) return { status: 'busy' };
        set({ warming: true });
        try {
            return await accountService.warmUpAllAccounts();
        } finally {
            set({ warming: false });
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
