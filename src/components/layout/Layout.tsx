import { Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useTranslation } from 'react-i18next';
import { useEffect, useRef } from 'react';
import {
    LayoutDashboard,
    Users,
    Terminal,
    Activity,
    ChartColumn,
    Settings,
    SunMoon,
    PanelLeftClose,
    PanelLeftOpen,
    LogOut,
    Menu,
    type LucideIcon,
} from 'lucide-react';
import logo from '../../../src-tauri/icons/64x64.png';
import BackgroundTaskRunner from '../common/BackgroundTaskRunner';
import ToastContainer, { showToast } from '../common/ToastContainer';
import { UpdateNotification } from '../UpdateNotification';
import { useConfigStore } from '../../stores/useConfigStore';
import { useAccountStore } from '../../stores/useAccountStore';
import { useLayoutStore } from '../../stores/useLayoutStore';
import { isAccountAbnormal } from '../../utils/accountStatus';
import { isMac, isTauri } from '../../utils/env';
import { usePedalModeStore } from '../../stores/usePedalModeStore';
import { PedalBanner } from '../pedal/PedalBanner';

function Sidebar({ close }: { close?: () => void }) {
    const { t } = useTranslation();
    const { pathname } = useLocation();
    const navigate = useNavigate();
    const { narrow, setNarrow } = useLayoutStore();
    const updateTheme = useConfigStore((s) => s.updateTheme);
    const abnormal = useAccountStore((s) => s.accounts.some((a) => isAccountAbnormal(a)));
    function item(path: string, label: string, Icon: LucideIcon, warning = false) {
        return (
            <button
                className="ag-navitem"
                aria-label={label}
                title={label}
                aria-current={path === pathname ? 'page' : undefined}
                onClick={() => {
                    close?.();
                    navigate(path);
                }}
            >
                <Icon size={16} />
                <span className="ag-navtext">{label}</span>
                {warning && <i className="ag-dot ag-wait" />}
            </button>
        );
    }
    return (
        <>
            <div className="ag-brand">
                <img alt="" src={logo} />
                <span className="ag-navtext">
                    Antigravity<span className="ag-toolword"> Tools</span>
                </span>
            </div>
            <nav aria-label={t('wb.menu')}>
                <div className="ag-navgroup">
                    <div className="ag-groupname">{t('wb.workspace')}</div>
                    {item('/', t('nav.dashboard'), LayoutDashboard)}
                    {item('/accounts', t('nav.accounts'), Users, abnormal)}
                    {isTauri() && item('/agy', t('nav.agy'), Terminal)}
                </div>
                <div className="ag-navgroup">
                    <div className="ag-groupname">{t('wb.analysis')}</div>
                    {item('/monitor', t('wb.logs'), Activity)}
                    {item('/token-stats', t('nav.token_stats'), ChartColumn)}
                </div>
            </nav>
            <div className="ag-foot">
                {item('/settings', t('nav.settings'), Settings)}
                <div className="ag-railtools">
                    <button
                        className="ag-ico"
                        title={t('wb.theme')}
                        onClick={() =>
                            void updateTheme(
                                document.documentElement.classList.contains('dark') ? 'light' : 'dark',
                            ).catch((error) => showToast(String(error), 'error'))
                        }
                    >
                        <SunMoon size={17} />
                    </button>
                    {!isTauri() && (
                        <button
                            className="ag-ico"
                            title={t('wb.logout')}
                            onClick={() => {
                                sessionStorage.removeItem('abv_admin_api_key');
                                localStorage.removeItem('abv_admin_api_key');
                                window.location.reload();
                            }}
                        >
                            <LogOut size={17} />
                        </button>
                    )}
                    {!close && (
                        <button
                            className="ag-ico"
                            title={t(narrow ? 'wb.open' : 'wb.rail')}
                            onClick={() => setNarrow(!narrow)}
                        >
                            {narrow ? <PanelLeftOpen size={17} /> : <PanelLeftClose size={17} />}
                        </button>
                    )}
                </div>
            </div>
        </>
    );
}

export default function Layout() {
    const { t } = useTranslation();
    const { narrow, compact } = useLayoutStore();
    const dialog = useRef<HTMLDialogElement>(null);
    const active = usePedalModeStore((s) => s.active);
    // Allow a session saved by an older version to restore its original priorities.
    useEffect(() => {
        if (!active) return;
        const recover = () => {
            const { accounts, updateAccountPriority, toggleProxyStatus } = useAccountStore.getState();
            if (accounts.length)
                void usePedalModeStore
                    .getState()
                    .checkAndAutoRecover(accounts, updateAccountPriority, toggleProxyStatus);
        };
        recover();
        const timer = setInterval(recover, 60000);
        return () => clearInterval(timer);
    }, [active]);
    return (
        <div className="ag-shell" data-narrow={narrow ? 'yes' : 'no'} data-compact={compact ? 'yes' : 'no'}>
            {isTauri() && isMac() && <div className="h-9 shrink-0" data-tauri-drag-region />}
            <BackgroundTaskRunner />
            <ToastContainer />
            <div className="ag-app">
                <aside className="ag-ui ag-sidebar">
                    <Sidebar />
                    <UpdateNotification />
                </aside>
                <dialog
                    className="ag-ui ag-mobile-nav"
                    ref={dialog}
                    aria-label={t('wb.menu')}
                    onClick={(e) => {
                        if (e.target === e.currentTarget) dialog.current?.close();
                    }}
                >
                    <Sidebar close={() => dialog.current?.close()} />
                </dialog>
                <main className="ag-work">
                    <div className="ag-ui ag-mobileonly">
                        <button
                            className="ag-hamb"
                            title={t('wb.menu')}
                            onClick={() => dialog.current?.showModal()}
                        >
                            <Menu size={16} />
                            Antigravity Tools
                        </button>
                    </div>
                    {active && <PedalBanner />}
                    <Outlet />
                </main>
            </div>
        </div>
    );
}
