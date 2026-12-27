import {
    ArrowDownToLine,
    CircleAlert,
    CircleArrowUp,
    CircleCheck,
    Clock3,
    Info,
    LoaderCircle,
    PackageCheck,
    RefreshCw,
} from 'lucide-react';
import { useTranslation } from 'react-i18next';
import logo from '../../../src-tauri/icons/64x64.png';
import { useUpdateStore } from '../../stores/useUpdateStore';
import { Group, NumberField, Toggle } from './Controls';

function VersionCard() {
    const { t, i18n } = useTranslation();
    const { current, latest, status, open, failedStep, settings, offered } = useUpdateStore();
    const ready = status === 'ready';
    const failed = status === 'error';
    const busy = ['checking', 'downloading', 'installing'].includes(status);
    const done = ready || status === 'up-to-date' || status === 'installed';
    const checkedAt = (settings?.last_check_time ?? 0) * 1000;
    const time = checkedAt > 0 && Number.isFinite(new Date(checkedAt).getTime()) ? new Date(checkedAt) : undefined;
    const lastCheck = time?.toLocaleString(i18n.language, {
        ...(time.toDateString() === new Date().toDateString() ? {} : { dateStyle: 'short' }),
        timeStyle: 'short',
    });
    const StatusIcon = busy
        ? LoaderCircle
        : failed
          ? CircleAlert
          : ready
            ? PackageCheck
            : done
              ? CircleCheck
              : offered
                ? CircleArrowUp
                : Info;
    const ButtonIcon = busy ? LoaderCircle : ready ? PackageCheck : offered ? ArrowDownToLine : RefreshCw;
    const label =
        status === 'idle' && lastCheck
            ? t('prefs.lastCheck', { time: lastCheck })
            : failed
              ? t(`prefs.failed.${failedStep}`)
              : t(`prefs.state.${status}`, { version: latest });
    const action = busy
        ? t(`prefs.busy.${status}`)
        : failed
          ? t(offered ? 'prefs.details' : 'prefs.checkAgain')
          : ready
            ? t('prefs.install')
            : offered
              ? t('prefs.view')
              : t('prefs.check');

    return (
        <section className="ag-panel pref-version" aria-label={t('prefs.version')} data-status={status}>
            <img src={logo} width={46} height={46} alt="" />
            <div className="pref-version-text">
                <div className="pref-product">
                    <h2>Antigravity Tools</h2>
                    <span>v{current}</span>
                </div>
                <div className="pref-state">
                    <span
                        className={done ? 'success' : failed ? 'error' : status === 'no_release' ? 'warning' : ''}
                        role="status"
                    >
                        <StatusIcon size={14} className={busy ? 'animate-spin' : undefined} />
                        {label}
                    </span>
                    {status !== 'idle' && lastCheck && (
                        <time dateTime={time?.toISOString()}>{t('prefs.lastCheck', { time: lastCheck })}</time>
                    )}
                </div>
            </div>
            <button
                type="button"
                className="ag-main"
                id="check-now"
                aria-haspopup="dialog"
                disabled={!open || busy}
                onClick={open}
            >
                <ButtonIcon size={15} className={busy ? 'animate-spin' : undefined} />
                {action}
            </button>
        </section>
    );
}

export default function AboutSettings({ paused }: { paused: boolean }) {
    const { t } = useTranslation();
    const { settings, load, save, loadFailed } = useUpdateStore();
    return (
        <div className="pref-about">
            <VersionCard />
            <Group icon={Clock3} title={t('prefs.updateSettings')}>
                {loadFailed ? (
                    <div className="pref-row">
                        <span role="alert" className="pref-error">
                            {t('prefs.loadError')}
                        </span>
                        <button onClick={() => void load()}>{t('common.retry')}</button>
                    </div>
                ) : settings ? (
                    <>
                        <Toggle
                            id="autoCheck"
                            label={t('prefs.autoCheck')}
                            description={t(paused ? 'prefs.autoPaused' : 'prefs.autoHint')}
                            checked={settings.auto_check}
                            disabled={paused}
                            onChange={auto_check => save({ auto_check })}
                        />
                        <NumberField
                            id="hours"
                            label={t('prefs.checkInterval')}
                            description={t('prefs.intervalHint')}
                            unit={t('prefs.hours')}
                            value={settings.check_interval_hours}
                            min={1}
                            max={168}
                            disabled={paused || !settings.auto_check}
                            onChange={check_interval_hours => save({ check_interval_hours })}
                        />
                    </>
                ) : (
                    <div className="pref-row" role="status">
                        {t('common.loading')}
                    </div>
                )}
            </Group>
            <p className="pref-copyright">© 2025–{new Date().getFullYear()} Antigravity Tools</p>
        </div>
    );
}
