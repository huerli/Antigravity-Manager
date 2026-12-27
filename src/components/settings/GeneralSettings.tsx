import { useEffect, useState } from 'react';
import { ChevronDown, Monitor, Moon, Palette, Power, Sun } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AppConfig } from '../../types/config';
import { useConfigStore } from '../../stores/useConfigStore';
import { useLayoutStore } from '../../stores/useLayoutStore';
import { isTauri } from '../../utils/env';
import { request } from '../../utils/request';
import { applyZoom, getStoredZoom, ZOOM_LEVELS } from '../../utils/zoom';
import { Segments } from '../layout/Workbench';
import { Group, Row, Toggle, useSettingAction } from './Controls';

export default function GeneralSettings({ config }: { config: AppConfig }) {
    const { t } = useTranslation();
    const { updateConfig, updateLanguage, updateTheme, mutateConfig } = useConfigStore();
    const { narrow, setNarrow, compact, setCompact } = useLayoutStore();
    const [zoom, setZoom] = useState(getStoredZoom);
    const [autostart, setAutostart] = useState<boolean>();
    const language = useSettingAction();
    const theme = useSettingAction();

    useEffect(() => {
        let active = true;
        const onZoom = () => setZoom(getStoredZoom());
        window.addEventListener('app-ui-zoom-change', onZoom);
        if (isTauri()) {
            // The user can also change autostart outside this app.
            void request<boolean>('is_auto_launch_enabled')
                .then(enabled => {
                    if (active) setAutostart(enabled);
                })
                .catch(() => {
                    if (active) setAutostart(!!useConfigStore.getState().config?.auto_launch);
                });
        }
        return () => {
            active = false;
            window.removeEventListener('app-ui-zoom-change', onZoom);
        };
    }, []);

    const themeLabel = t('settings.general.theme');
    const languageLabel = t('settings.general.language');
    return (
        <>
            <Group icon={Palette} title={t('prefs.appearance')}>
                <Row id="theme" label={themeLabel} feedback={theme.feedback}>
                    <Segments
                        label={themeLabel}
                        value={config.theme}
                        options={[
                            [
                                'system',
                                <>
                                    <Monitor size={14} />
                                    {t('settings.general.theme_system')}
                                </>,
                            ],
                            [
                                'light',
                                <>
                                    <Sun size={14} />
                                    {t('settings.general.theme_light')}
                                </>,
                            ],
                            [
                                'dark',
                                <>
                                    <Moon size={14} />
                                    {t('settings.general.theme_dark')}
                                </>,
                            ],
                        ]}
                        onChange={value => void theme.run(() => updateTheme(value))}
                    />
                </Row>
                <Row id="language" label={languageLabel} feedback={language.feedback}>
                    <Segments
                        label={languageLabel}
                        value={config.language}
                        options={[
                            ['zh', '中文'],
                            ['en', 'English'],
                        ]}
                        onChange={value => void language.run(() => updateLanguage(value))}
                    />
                </Row>
                <Row id="sidebar" label={t('wb.sidebar')}>
                    <Segments
                        label={t('wb.sidebar')}
                        value={narrow ? 'collapsed' : 'expanded'}
                        options={[
                            ['expanded', t('wb.expanded')],
                            ['collapsed', t('wb.collapsed')],
                        ]}
                        onChange={v => setNarrow(v === 'collapsed')}
                    />
                </Row>
                <Row id="density" label={t('wb.density')}>
                    <Segments
                        label={t('wb.density')}
                        value={compact ? 'compact' : 'normal'}
                        options={[
                            ['normal', t('wb.normal')],
                            ['compact', t('wb.compact')],
                        ]}
                        onChange={v => setCompact(v === 'compact')}
                    />
                </Row>
                <Row id="zoom" label={t('prefs.zoom')}>
                    <div className="pref-select">
                        <select
                            id="zoom"
                            aria-labelledby="label-zoom"
                            value={zoom}
                            onChange={e => applyZoom(Number(e.target.value))}
                        >
                            {ZOOM_LEVELS.map(level => (
                                <option key={level} value={level}>
                                    {level}%{level === 100 ? ` (${t('settings.general.ui_zoom_default')})` : ''}
                                </option>
                            ))}
                        </select>
                        <ChevronDown size={14} />
                    </div>
                </Row>
            </Group>
            {isTauri() && (
                <Group icon={Power} title={t('prefs.startup')}>
                    <Toggle
                        id="launch"
                        label={t('prefs.launch')}
                        checked={autostart ?? !!config.auto_launch}
                        disabled={autostart === undefined}
                        onChange={async enable => {
                            await mutateConfig(() => request('toggle_auto_launch', { enable }));
                            setAutostart(enable);
                        }}
                    />
                    <Toggle
                        id="quietStart"
                        label={t('prefs.quietStart')}
                        description={t('prefs.quietDesc')}
                        checked={config.quiet_autostart !== false}
                        disabled={!autostart}
                        onChange={quiet_autostart => updateConfig(c => ({ ...c, quiet_autostart }))}
                    />
                    <Toggle
                        id="lightweight"
                        label={t('prefs.lightweight')}
                        description={t('prefs.lightDesc')}
                        checked={!!config.lightweight_mode}
                        onChange={lightweight_mode => updateConfig(c => ({ ...c, lightweight_mode }))}
                    />
                </Group>
            )}
        </>
    );
}
