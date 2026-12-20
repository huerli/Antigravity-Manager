import React, { useEffect, useRef } from 'react';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getVersion } from '@tauri-apps/api/app';
import { openUrl } from '@tauri-apps/plugin-opener';
import { isTauri } from '../utils/env';
import type {
  ToolboxUpdaterCheckResult,
  ToolboxUpdaterDialogInstance,
  ToolboxUpdaterDownloadResult,
} from '../types/toolbox-updater';
import '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.css';
import '../../../shared/toolbox-updater/ui/toolbox-updater-dialog.js';

interface StoredUpdateSettings {
  auto_check: boolean;
  last_check_time: number;
  check_interval_hours: number;
}

export const UpdateNotification: React.FC = () => {
  const triggerRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!isTauri() || !window.ToolboxUpdaterDialog) {
      return;
    }

    let disposed = false;
    let instance: ToolboxUpdaterDialogInstance | null = null;
    let unlistenTrigger: (() => void) | null = null;
    let startupTimer: ReturnType<typeof setTimeout> | null = null;

    const init = async () => {
      const [currentVersion, settings] = await Promise.all([
        getVersion().catch(() => ''),
        invoke<StoredUpdateSettings>('get_update_settings').catch(() => ({
          auto_check: true,
          last_check_time: 0,
          check_interval_hours: 24,
        })),
      ]);
      if (disposed || !window.ToolboxUpdaterDialog) return;

      instance = window.ToolboxUpdaterDialog.create({
        appName: 'Antigravity Tools',
        trigger: triggerRef.current,
        currentVersion,
        installHint: '安装将停止本地代理与 AGY 调度任务并退出或重启应用，请先保存进行中的工作。',
        check: async () => {
          const res = await invoke<ToolboxUpdaterCheckResult>('toolbox_check_update');
          void invoke('update_last_check_time').catch(() => {});
          return res;
        },
        download: async (version, onProgress) => {
          const unlistenProgress = await listen('update-progress', (event) => {
            onProgress(event.payload);
          });
          try {
            return await invoke<ToolboxUpdaterDownloadResult>('toolbox_download_update', {
              version,
            });
          } finally {
            unlistenProgress();
          }
        },
        cancel: async () => {
          await invoke('toolbox_cancel_update');
        },
        install: async ({ version, installerPath }) => {
          await invoke('toolbox_install_update', {
            version,
            installerPath,
          });
        },
        openRelease: async (url) => {
          await openUrl(url);
        },
        autoCheck: {
          checked: settings.auto_check,
          read: async () => (await invoke<StoredUpdateSettings>('get_update_settings')).auto_check,
          label: '启动时自动检查更新',
          onChange: async (enabled) => {
            await invoke('save_update_settings', {
              settings: { auto_check: enabled },
            });
            window.dispatchEvent(new CustomEvent('app-auto-check-change', { detail: enabled }));
          },
        },
      });

      const unlisten = await listen('app://trigger-update', () => {
        if (!disposed && instance) {
          instance.open({ forceCheck: true });
        }
      });
      if (disposed) {
        unlisten();
        return;
      }
      unlistenTrigger = unlisten;

      startupTimer = setTimeout(async () => {
        if (disposed || !instance) return;
        try {
          const shouldCheck = await invoke<boolean>('should_check_updates');
          if (!shouldCheck || disposed || !instance) return;
          if (!disposed && instance?.getState().status === 'idle') {
            await instance.check();
          }
        } catch (err) {
          console.warn('[Updater] Silent startup update check failed:', err);
        }
      }, 2000);
    };

    void init();

    return () => {
      disposed = true;
      if (startupTimer) clearTimeout(startupTimer);
      if (unlistenTrigger) unlistenTrigger();
      if (instance) {
        instance.destroy();
        instance = null;
      }
    };
  }, []);

  return <button type="button" ref={triggerRef} className="tbu-update-entry shrink-0 rounded-lg px-2 py-1.5 text-xs" hidden />;
};
