import { createBrowserRouter, RouterProvider, Navigate } from 'react-router-dom';

import Layout from './components/layout/Layout';
import Dashboard from './pages/Dashboard';
import Accounts from './pages/Accounts';
import Settings from './pages/Settings';
import Monitor from './pages/Monitor';
import TokenStats from './pages/TokenStats';
import ThemeManager from './components/common/ThemeManager';
import ZoomManager from './components/common/ZoomManager';
import DebugConsole from './components/debug/DebugConsole';
import { useEffect } from 'react';
import { MotionConfig } from 'framer-motion';
import { useConfigStore, normalizeLanguageCode } from './stores/useConfigStore';
import { useAccountStore } from './stores/useAccountStore';
import { useTranslation } from 'react-i18next';
import { listen } from '@tauri-apps/api/event';
import { isTauri } from './utils/env';
import { AdminAuthGuard } from './components/common/AdminAuthGuard';
const router = createBrowserRouter([
  {
    path: '/',
    element: <Layout />,
    errorElement: <Navigate to="/" replace />,
    children: [
      {
        index: true,
        element: <Dashboard />,
      },
      {
        path: 'index.html',
        element: <Navigate to="/" replace />,
      },
      {
        path: 'accounts',
        element: <Accounts />,
      },
      ...(isTauri() ? [{
        path: 'agy',
        lazy: () => import('./pages/AgyTasks'),
      }] : []),
      {
        path: 'monitor',
        element: <Monitor />,
      },
      {
        path: 'token-stats',
        element: <TokenStats />,
      },
      {
        path: 'settings',
        element: <Settings />,
      },
      {
        path: '*',
        element: <Navigate to="/" replace />,
      },
    ],
  },
]);

function App() {
  const language = useConfigStore((state) => state.config?.language);
  const loadConfig = useConfigStore((state) => state.loadConfig);
  const fetchCurrentAccount = useAccountStore((state) => state.fetchCurrentAccount);
  const fetchAccounts = useAccountStore((state) => state.fetchAccounts);
  const { i18n } = useTranslation();

  useEffect(() => {
    loadConfig();
  }, [loadConfig]);

  useEffect(() => {
    if (!language) return;
    const targetLang = normalizeLanguageCode(language);
    document.documentElement.lang = targetLang;
    document.documentElement.dir = targetLang === 'ar' ? 'rtl' : 'ltr';
    if (targetLang !== normalizeLanguageCode(i18n.language)) {
      void i18n.changeLanguage(targetLang);
    }
  }, [language, i18n]);

  // 全局滚动条微交互：仅在滚动时显示，停止滚动 1 秒后自动平滑淡出隐藏
  useEffect(() => {
    const scrollTimers = new Map<HTMLElement, ReturnType<typeof setTimeout>>();

    const handleScroll = (e: Event) => {
      const target = e.target;
      if (!target || !(target instanceof HTMLElement)) return;

      target.setAttribute('data-scrolling', 'true');
      const existingTimer = scrollTimers.get(target);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }

      const timer = setTimeout(() => {
        target.removeAttribute('data-scrolling');
        scrollTimers.delete(target);
      }, 1000);

      scrollTimers.set(target, timer);
    };

    window.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    return () => {
      window.removeEventListener('scroll', handleScroll, { capture: true });
      for (const [target, timer] of scrollTimers) {
        clearTimeout(timer);
        target.removeAttribute('data-scrolling');
      }
      scrollTimers.clear();
    };
  }, []);

  // Listen for tray events
  useEffect(() => {
    if (!isTauri()) return;
    const unlistenPromises: Promise<() => void>[] = [];

    // 监听托盘切换账号事件
    unlistenPromises.push(
      listen('tray://account-switched', () => {
        console.log('[App] Tray account switched, refreshing...');
        fetchCurrentAccount();
        fetchAccounts();
      })
    );

    // 监听托盘刷新事件
    unlistenPromises.push(
      listen('tray://refresh-current', () => {
        console.log('[App] Tray refresh triggered, refreshing...');
        fetchCurrentAccount();
        fetchAccounts();
      })
    );

    // 监听后端全量/流式刷新事件 (Command / Scheduler)
    let syncTimer: ReturnType<typeof setTimeout> | null = null;
    unlistenPromises.push(
      listen('accounts://refreshed', () => {
        if (syncTimer) clearTimeout(syncTimer);
        syncTimer = setTimeout(() => {
          fetchCurrentAccount();
          fetchAccounts(true);
        }, 100);
      })
    );

    // Tray changes and local saves use the same configuration queue.
    unlistenPromises.push(listen('config://updated', () => loadConfig()));

    // Cleanup
    return () => {
      if (syncTimer) clearTimeout(syncTimer);
      for (const pending of unlistenPromises) void pending.then(stop => stop()).catch(console.error);
    };
  }, [fetchCurrentAccount, fetchAccounts, loadConfig]);

  return (
    <MotionConfig reducedMotion="user">
      <AdminAuthGuard>
        <ThemeManager />
        <ZoomManager />
        <DebugConsole />
        <RouterProvider router={router} />
      </AdminAuthGuard>
    </MotionConfig>
  );
}

export default App;