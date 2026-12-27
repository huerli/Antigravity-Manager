import { useEffect, useState } from 'react';
import { ArrowUpRight, FolderOpen, Search, SlidersHorizontal, Terminal, Trash2 } from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import { useConfigStore } from '../../stores/useConfigStore';
import { useDebugConsole } from '../../stores/useDebugConsole';
import type { AppConfig } from '../../types/config';
import { isTauri } from '../../utils/env';
import { request } from '../../utils/request';
import { showToast } from '../common/ToastContainer';
import DebugConsole from '../debug/DebugConsole';
import { Dialog } from '../layout/Workbench';
import { Group, Row, Toggle, useSettingAction } from './Controls';
import { formatArgs, type PathDrafts, type PathKey } from './pathDrafts';

function normalizePath(path: string) {
    return path
        .replace(/^\\\\\?\\UNC\\/i, '\\\\')
        .replace(/^\/\/\?\/UNC\//i, '//')
        .replace(/^(\\\\\?\\|\/\/\?\/)/, '');
}

interface Props {
    config: AppConfig;
    paths: PathDrafts;
}

function PathRow({
    config,
    paths,
    field,
    label,
    hint,
    detect,
}: Props & {
    field: PathKey;
    label: string;
    hint: string;
    detect?: string;
}) {
    const { t } = useTranslation();
    const { feedback, pending, run } = useSettingAction();
    const disabled = pending || paths.pending;
    const directory = field === 'default_export_path' || field === 'logPath';
    const edit = (value: string) => paths.edit(config, field, value);
    const browse = async () => {
        const path = await open({ title: label, directory, multiple: false });
        if (typeof path === 'string') edit(path);
    };
    const detectValue = async () => {
        if (!detect) return;
        if (field === 'antigravity_args') {
            edit(formatArgs(await request<string[]>(detect)));
        } else {
            const path = await request<string>(detect, { bypassConfig: true });
            if (!path) throw new Error(t('prefs.noPath'));
            edit(path);
        }
    };
    const value = paths.value(config, field);
    return (
        <Row id={field} label={label} className="pref-path" feedback={pending && feedback}>
            <input
                id={field}
                type="text"
                className={paths.dirty(field) ? 'pref-dirty' : ''}
                aria-labelledby={`label-${field}`}
                spellCheck={false}
                autoComplete="off"
                title={value || hint}
                placeholder={hint}
                value={value}
                disabled={disabled}
                readOnly={field === 'default_export_path' && isTauri()}
                onChange={e => edit(e.target.value)}
            />
            {detect && (
                <button
                    disabled={disabled}
                    aria-label={`${label} · ${t('prefs.detect')}`}
                    onClick={() => void run(detectValue)}
                >
                    <Search size={14} />
                    {t('prefs.detect')}
                </button>
            )}
            {isTauri() && field !== 'antigravity_args' && (
                <button
                    disabled={disabled}
                    aria-label={`${label} · ${t('prefs.browse')}`}
                    onClick={() => void run(browse)}
                >
                    <FolderOpen size={14} />
                    {t('prefs.browse')}
                </button>
            )}
            {field === 'default_export_path' && isTauri() && value && (
                <button disabled={disabled} aria-label={`${label} · ${t('common.clear')}`} onClick={() => edit('')}>
                    {t('common.clear')}
                </button>
            )}
        </Row>
    );
}

function DataDirectory() {
    const { t } = useTranslation();
    const [path, setPath] = useState('');
    const [destination, setDestination] = useState('');
    const [error, setError] = useState('');
    const [moving, setMoving] = useState(false);
    const { run, pending } = useSettingAction();

    useEffect(() => {
        let active = true;
        void request<string>('get_data_dir_path')
            .then(dir => {
                if (active) setPath(normalizePath(dir));
            })
            .catch(e => {
                if (active) showToast(String(e), 'error');
            });
        return () => {
            active = false;
        };
    }, []);

    const choose = async () => {
        const dir = await open({ directory: true, multiple: false, title: t('settings.advanced.data_dir_select') });
        if (typeof dir === 'string' && normalizePath(dir) !== path) {
            setError('');
            setDestination(dir);
        }
    };
    const migrate = async () => {
        if (!destination || moving) return;
        setMoving(true);
        setError('');
        try {
            const next = await request<string>('set_data_dir', { path: destination });
            setPath(normalizePath(next));
            setDestination('');
            showToast(t('settings.advanced.data_dir_restart_hint'), 'success');
        } catch (e) {
            setError(String(e));
        } finally {
            setMoving(false);
        }
    };
    return (
        <>
            <Row id="dataPath" label={t('prefs.dataDir')} className="pref-path">
                <input
                    id="dataPath"
                    aria-labelledby="label-dataPath"
                    readOnly
                    value={path}
                    title={path}
                    placeholder="—"
                />
                {isTauri() && (
                    <>
                        <button disabled={pending || !path} onClick={() => void run(choose)}>
                            <FolderOpen size={14} />
                            {t('prefs.browse')}
                        </button>
                        <button
                            disabled={pending || !path}
                            onClick={() => void run(() => request<void>('open_data_folder'))}
                        >
                            <ArrowUpRight size={14} />
                            {t('settings.advanced.open_btn')}
                        </button>
                    </>
                )}
            </Row>
            {destination && (
                <Dialog
                    title={t('settings.advanced.data_dir_migrate_title')}
                    close={() => setDestination('')}
                    busy={moving}
                >
                    <p>{t('prefs.moveHint')}</p>
                    <p className="pref-destination">{normalizePath(destination)}</p>
                    {error && (
                        <p className="pref-error" role="alert">
                            {error}
                        </p>
                    )}
                    <div className="pref-buttons">
                        <button disabled={moving} onClick={() => setDestination('')}>
                            {t('common.cancel')}
                        </button>
                        <button className="ag-main" disabled={moving} onClick={() => void migrate()}>
                            {t(moving ? 'prefs.moving' : 'prefs.move')}
                        </button>
                    </div>
                </Dialog>
            )}
        </>
    );
}

function ClearCache() {
    const { t } = useTranslation();
    const [armed, setArmed] = useState(false);
    const { pending, run } = useSettingAction();
    useEffect(() => {
        if (!armed) return;
        const timer = window.setTimeout(() => setArmed(false), 3000);
        return () => window.clearTimeout(timer);
    }, [armed]);
    const clear = async () => {
        setArmed(false);
        const result = await request<{ cleared_paths: string[]; total_size_freed: number; errors: string[] }>(
            'clear_antigravity_cache',
        );
        if (result.errors.length) throw new Error(result.errors[0]);
        if (result.cleared_paths.length) {
            const size = (result.total_size_freed / 1024 / 1024).toFixed(2);
            showToast(t('settings.advanced.cache_cleared_success', { size }), 'success');
        } else {
            showToast(t('settings.advanced.cache_not_found'));
        }
    };
    return (
        <Row id="cache" label={t('prefs.cache')} description={t('prefs.closeFirst')} className="pref-cache">
            <button
                id="clearCache"
                className="pref-clear"
                disabled={pending}
                onBlur={() => setArmed(false)}
                onKeyDown={e => {
                    if (e.key === 'Escape') setArmed(false);
                }}
                onClick={() => (armed ? void run(clear) : setArmed(true))}
            >
                <Trash2 size={14} />
                {t(armed ? 'prefs.confirmClear' : 'prefs.clear')}
            </button>
        </Row>
    );
}

export default function AdvancedSettings({ config, paths }: Props) {
    const { t } = useTranslation();
    const update = useConfigStore(s => s.updateConfig);
    const debug = useDebugConsole(s => s.isEnabled);
    const setDebug = useDebugConsole(s => s.setEnabled);
    const props = { config, paths };
    const log = !!config.proxy.debug_logging?.enabled;
    return (
        <>
            <Group icon={FolderOpen} title={t('prefs.storage')}>
                <PathRow {...props} field="default_export_path" label={t('prefs.export')} hint={t('prefs.ask')} />
                <DataDirectory />
            </Group>
            <Group icon={Terminal} title={t('prefs.paths')}>
                <PathRow
                    {...props}
                    field="antigravity_executable"
                    label={t('prefs.classicPath')}
                    hint={t('prefs.auto')}
                    detect="get_antigravity_path"
                />
                <PathRow
                    {...props}
                    field="antigravity_cli_executable"
                    label={t('prefs.cliPath')}
                    hint={t('prefs.auto')}
                    detect={isTauri() ? 'get_antigravity_cli_path' : undefined}
                />
                <PathRow
                    {...props}
                    field="antigravity_ide_executable"
                    label={t('prefs.idePath')}
                    hint={t('prefs.unset')}
                />
                <PathRow
                    {...props}
                    field="antigravity_args"
                    label={t('prefs.args')}
                    hint={t('prefs.useDefault')}
                    detect="get_antigravity_args"
                />
            </Group>
            <Group icon={SlidersHorizontal} title={t('prefs.maintenance')}>
                <Toggle
                    id="log"
                    label={t('prefs.log')}
                    description={t('prefs.logHint')}
                    checked={log}
                    onChange={enabled =>
                        update(c => ({
                            ...c,
                            proxy: { ...c.proxy, debug_logging: { ...c.proxy.debug_logging, enabled } },
                        }))
                    }
                />
                {(log || paths.dirty('logPath')) && (
                    <PathRow {...props} field="logPath" label={t('prefs.logPath')} hint={t('prefs.defaultDir')} />
                )}
                <Toggle
                    id="console"
                    label={t('prefs.console')}
                    description={t('prefs.consoleHint')}
                    checked={debug}
                    onChange={setDebug}
                />
                {debug && (
                    <div className="pref-console">
                        <DebugConsole embedded />
                    </div>
                )}
                <ClearCache />
            </Group>
        </>
    );
}
