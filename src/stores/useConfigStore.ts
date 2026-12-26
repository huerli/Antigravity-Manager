import { create } from 'zustand';
import { AppConfig } from '../types/config';
import * as configService from '../services/configService';
import { ConfigCoordinator } from '../services/configCoordinator';
import { normalizeLanguageCode } from '../i18n';

const coordinator = new ConfigCoordinator(
    {
        load: configService.loadConfig,
        save: async config => {
            const saved = await configService.saveConfig(config);
            const { isTauri } = await import('../utils/env');
            if (isTauri()) {
                const { invoke } = await import('@tauri-apps/api/core');
                await invoke('set_window_theme', { theme: saved.theme }).catch(() => {});
            }
            return saved;
        },
    },
    config => useConfigStore.setState({ config: { ...config, language: normalizeLanguageCode(config.language) } }),
);

interface ConfigState {
    config: AppConfig | null;
    loading: boolean;
    error: string | null;

    // Actions
    loadConfig: () => Promise<void>;
    saveConfig: (config: AppConfig, silent?: boolean) => Promise<void>;
    updateConfig: (update: (config: AppConfig) => AppConfig) => Promise<void>;
    mutateConfig: (action: () => Promise<unknown>) => Promise<void>;
    updateTheme: (theme: string) => Promise<void>;
    updateLanguage: (language: string) => Promise<void>;
}

export const useConfigStore = create<ConfigState>((set, get) => ({
    config: null,
    loading: false,
    error: null,

    loadConfig: async () => {
        set({ loading: true, error: null });
        try {
            await coordinator.load();
        } catch (error) {
            set({ error: String(error) });
        } finally {
            set({ loading: false });
        }
    },

    saveConfig: async (config: AppConfig, silent = false) => {
        set({ loading: !silent, error: null });
        try {
            await coordinator.save(config);
        } catch (error) {
            set({ error: String(error) });
            throw error;
        } finally {
            set({ loading: false });
        }
    },

    updateConfig: async update => {
        set({ error: null });
        try {
            await coordinator.update(update);
        } catch (error) {
            set({ error: String(error) });
            throw error;
        }
    },

    mutateConfig: async action => {
        set({ error: null });
        try {
            await coordinator.mutate(action);
        } catch (error) {
            set({ error: String(error) });
            throw error;
        }
    },

    updateTheme: async (theme: string) => {
        const current = get().config;
        if (!current || current.theme === theme) return;
        await get().updateConfig(config => ({ ...config, theme }));
    },

    updateLanguage: async (language: string) => {
        const current = get().config;
        const normalized = normalizeLanguageCode(language);
        if (!current || current.language === normalized) return;
        await get().updateConfig(config => ({ ...config, language: normalized }));
    },
}));
