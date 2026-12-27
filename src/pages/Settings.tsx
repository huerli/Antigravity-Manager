import { useRef, useState } from 'react';
import { LoaderCircle, Save } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { useConfigStore } from '../stores/useConfigStore';
import AboutSettings from '../components/settings/AboutSettings';
import GeneralSettings from '../components/settings/GeneralSettings';
import AccountSettings from '../components/settings/AccountSettings';
import AdvancedSettings from '../components/settings/AdvancedSettings';
import { usePathDrafts } from '../components/settings/pathDrafts';

const tabs = ['about', 'general', 'account', 'advanced'] as const;
type Tab = (typeof tabs)[number];

export default function Settings() {
    const { t } = useTranslation();
    const [active, setActive] = useState<Tab>('about');
    const stage = useRef<HTMLDivElement>(null);
    const paths = usePathDrafts();
    const { config, error, loadConfig, loading } = useConfigStore();
    const select = (tab: Tab) => {
        setActive(tab);
        if (stage.current) stage.current.scrollTop = 0;
    };

    return (
        <div className="ag-stage pref-stage" ref={stage}>
            <div className="ag-ui pref-content" lang={config?.language}>
                <h1>{t('nav.settings')}</h1>
                <nav className="pref-tabs" role="tablist" aria-label={t('prefs.categories')}>
                    {tabs.map((tab, index) => (
                        <button
                            key={tab}
                            type="button"
                            role="tab"
                            id={`tab-${tab}`}
                            data-tab={tab}
                            aria-selected={tab === active}
                            tabIndex={tab === active ? 0 : -1}
                            aria-controls="settings-page"
                            onClick={() => select(tab)}
                            onKeyDown={event => {
                                const target = {
                                    Home: 0,
                                    End: tabs.length - 1,
                                    ArrowLeft: (index + tabs.length - 1) % tabs.length,
                                    ArrowRight: (index + 1) % tabs.length,
                                }[event.key];
                                if (target === undefined) return;
                                event.preventDefault();
                                select(tabs[target]);
                                document.getElementById(`tab-${tabs[target]}`)?.focus();
                            }}
                        >
                            {t(`prefs.tabs.${tab}`)}
                        </button>
                    ))}
                </nav>
                <div id="settings-page" role="tabpanel" aria-labelledby={`tab-${active}`}>
                    {config ? (
                        <>
                            {active === 'about' && <AboutSettings paused={!!config.silent_mode} />}
                            {active === 'general' && <GeneralSettings config={config} />}
                            {active === 'account' && <AccountSettings config={config} />}
                            {active === 'advanced' && <AdvancedSettings config={config} paths={paths} />}
                        </>
                    ) : error ? (
                        <div className="ag-panel pref-panel pref-row">
                            <span role="alert" className="pref-error">
                                {t('prefs.loadError')}
                            </span>
                            <button disabled={loading} onClick={() => void loadConfig()}>
                                {t('common.retry')}
                            </button>
                        </div>
                    ) : (
                        <p role="status">{t('common.loading')}</p>
                    )}
                </div>
                {paths.count > 0 && (
                    <div className="pref-save ag-panel">
                        <span role="status">{t('prefs.unsaved', { count: paths.count })}</span>
                        <button data-action="discard" disabled={paths.pending} onClick={paths.discard}>
                            {t('prefs.discard')}
                        </button>
                        <button
                            className="ag-main"
                            data-action="save"
                            disabled={paths.pending}
                            onClick={() => void paths.save()}
                        >
                            {paths.pending ? (
                                <LoaderCircle className="animate-spin" size={14} />
                            ) : (
                                <Save size={14} />
                            )}
                            {t('prefs.save')}
                        </button>
                    </div>
                )}
            </div>
        </div>
    );
}
