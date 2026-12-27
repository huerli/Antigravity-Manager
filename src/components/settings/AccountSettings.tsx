import { useState } from 'react';
import { Check, RefreshCw, ShieldCheck } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { getAllModelIds, getModelConfig } from '../../config/modelConfig';
import { useConfigStore } from '../../stores/useConfigStore';
import type { AppConfig, ClassicAutoSwitchConfig, QuotaProtectionConfig } from '../../types/config';
import { isTauri } from '../../utils/env';
import { Group, NumberField, Row, Toggle, useSettingAction } from './Controls';

const pools = ['gemini', 'claude'];

function classicPolicy(config: AppConfig): ClassicAutoSwitchConfig {
    const policy = config.classic_auto_switch;
    // The backend still honours the original boolean when the newer policy is off.
    if (!policy?.enabled && config.auto_switch_classic_depleted) {
        return {
            enabled: true,
            threshold_percentage: 0,
            monitored_models: ['gemini-3.8-flash', 'claude', 'gemini-3.1-pro-high'],
        };
    }
    return policy ?? { enabled: false, threshold_percentage: 0, monitored_models: pools };
}

// Group old model IDs for display only. Editing a threshold must not change them.
function selectedPools(saved: string[]) {
    const selected = pools.filter(pool =>
        saved.some(id =>
            pool === 'gemini' ? /gemini|flash|pro/i.test(id) : /claude|third|3p|gpt|sonnet|opus/i.test(id),
        ),
    );
    return selected.length ? selected : pools;
}

const modelLabel = (id: string) => getModelConfig(id)?.shortLabel || (id === 'claude' ? 'Claude' : id);

// Several variants share a display name. Keep the stored IDs until that chip
// is removed, including legacy group keys absent from the current catalogue.
const catalogue = new Map<string, string>();
for (const id of getAllModelIds()) {
    const label = modelLabel(id);
    if (!catalogue.has(label)) catalogue.set(label, id);
}

function ModelSelection({
    id,
    selected,
    onChange,
}: {
    id: 'classicList' | 'warmList' | 'protectList';
    selected: string[];
    onChange: (ids: string[]) => Promise<void>;
}) {
    const { t } = useTranslation();
    const { pending, run, feedback } = useSettingAction();
    const [required, setRequired] = useState(false);
    const [initial] = useState(selected);
    const classic = id === 'classicList';
    const labelOf = classic
        ? (key: string) => (key === 'gemini' ? 'Gemini' : t('prefs.account.thirdParty'))
        : modelLabel;
    const choices = classic ? new Map<string, string>() : new Map(catalogue);
    for (const key of classic ? pools : [...initial, ...selected]) {
        const label = labelOf(key);
        if (!choices.has(label)) choices.set(label, key);
    }
    const active = new Set(selected.map(labelOf));

    function toggle(label: string, key: string) {
        if (pending) return;
        const checked = active.has(label);
        if (checked && active.size === 1) {
            setRequired(true);
            return;
        }
        setRequired(false);
        const next = checked ? selected.filter(item => labelOf(item) !== label) : [...selected, key];
        void run(() => onChange(next));
    }

    return (
        <div className="pref-models" data-models={id}>
            <label id={`label-${id}`}>
                {t('prefs.account.selection')} · {active.size}/{choices.size} {feedback}
            </label>
            <div
                className={classic ? 'pref-options' : 'pref-options pref-scroll'}
                role="group"
                aria-labelledby={`label-${id}`}
                aria-busy={pending}
            >
                {Array.from(choices, ([label, key]) => (
                    <button
                        key={key}
                        type="button"
                        className="pref-chip"
                        aria-pressed={active.has(label)}
                        aria-disabled={pending}
                        onClick={() => toggle(label, key)}
                    >
                        {active.has(label) && <Check size={12} aria-hidden="true" />}
                        {label}
                    </button>
                ))}
            </div>
            {required && (
                <p className="pref-error" role="status">
                    {t('prefs.account.minimum')}
                </p>
            )}
        </div>
    );
}

function WslHome({ value }: { value: string }) {
    const { t } = useTranslation();
    const update = useConfigStore(s => s.updateConfig);
    const { pending, run, feedback } = useSettingAction();
    const [draft, setDraft] = useState<string>();
    return (
        <Row
            id="home"
            label={t('prefs.account.home')}
            description={t('settings.account.wsl_custom_home_desc')}
            className="pref-path"
            feedback={feedback}
        >
            <input
                type="text"
                id="home"
                aria-labelledby="label-home"
                aria-describedby="desc-home"
                placeholder={String.raw`\\wsl.localhost\Ubuntu\home\user`}
                autoComplete="off"
                spellCheck={false}
                value={draft ?? value}
                readOnly={pending}
                onChange={event => setDraft(event.target.value)}
                onKeyDown={event => {
                    if (event.nativeEvent.isComposing) return;
                    if (event.key === 'Enter') event.currentTarget.blur();
                    if (event.key === 'Escape') setDraft(undefined);
                }}
                onBlur={() => {
                    if (draft === undefined) return;
                    const home = draft.trim();
                    setDraft(undefined);
                    if (home !== value) void run(() => update(c => ({ ...c, wsl_custom_home: home })));
                }}
            />
        </Row>
    );
}

export default function AccountSettings({ config }: { config: AppConfig }) {
    const { t } = useTranslation();
    const update = useConfigStore(s => s.updateConfig);
    const quiet = !!config.silent_mode;
    const classic = classicPolicy(config);
    const warmup = config.scheduled_warmup;
    const protection = config.quota_protection;
    const windows = isTauri() && /windows/i.test(navigator.userAgent);

    const changeClassic = (patch: Partial<ClassicAutoSwitchConfig>) =>
        update(c => {
            const next = { ...classicPolicy(c), ...patch };
            if (next.enabled && !next.monitored_models.length) next.monitored_models = pools;
            return {
                ...c,
                ...(c.auto_switch_classic_depleted ? { auto_switch_classic_depleted: false } : {}),
                classic_auto_switch: next,
            };
        });
    const changeProtection = (patch: Partial<QuotaProtectionConfig>) =>
        update(c => {
            const next = { ...c.quota_protection, ...patch };
            if (next.enabled && !next.monitored_models.length) next.monitored_models = ['claude'];
            return { ...c, quota_protection: next, auto_refresh: next.enabled || c.auto_refresh };
        });

    return (
        <>
            <Group icon={RefreshCw} title={t('prefs.account.refreshGroup')}>
                <Toggle
                    id="background"
                    label={t('prefs.account.quiet')}
                    description={t('prefs.account.quietHint')}
                    checked={quiet}
                    onChange={silent_mode => update(c => ({ ...c, silent_mode }))}
                />
                <Toggle
                    id="onLaunch"
                    label={t('settings.account.startup_refresh')}
                    description={t('prefs.account.startupHint')}
                    checked={config.startup_refresh !== false}
                    disabled={quiet}
                    onChange={startup_refresh => update(c => ({ ...c, startup_refresh }))}
                />
                <NumberField
                    id="concurrency"
                    label={t('prefs.account.concurrency')}
                    description={t('prefs.account.concurrencyHint')}
                    value={config.refresh_concurrency ?? 5}
                    min={1}
                    max={20}
                    unit={t('prefs.account.parallel')}
                    onChange={refresh_concurrency => update(c => ({ ...c, refresh_concurrency }))}
                />
                <Toggle
                    id="refresh"
                    label={t('prefs.account.refresh')}
                    description={
                        protection.enabled ? t('prefs.account.refreshLocked') : t('prefs.account.refreshHint')
                    }
                    checked={config.auto_refresh}
                    disabled={quiet || protection.enabled}
                    onChange={auto_refresh => update(c => ({ ...c, auto_refresh }))}
                />
                <NumberField
                    id="interval"
                    label={t('prefs.account.interval')}
                    value={config.refresh_interval}
                    min={1}
                    max={35791}
                    unit={t('prefs.account.minutes')}
                    disabled={quiet || !config.auto_refresh}
                    onChange={refresh_interval => update(c => ({ ...c, refresh_interval }))}
                />
            </Group>
            <Group icon={ShieldCheck} title={t('prefs.account.policies')}>
                <Toggle
                    id="classic"
                    label={t('prefs.account.classic')}
                    description={t('prefs.account.classicHint')}
                    checked={classic.enabled}
                    onChange={enabled => changeClassic({ enabled })}
                />
                {classic.enabled && (
                    <>
                        <NumberField
                            id="classicLimit"
                            label={t('prefs.account.switchThreshold')}
                            description={t('prefs.account.switchHint')}
                            value={classic.threshold_percentage}
                            min={0}
                            max={99}
                            unit="%"
                            onChange={threshold_percentage => changeClassic({ threshold_percentage })}
                        />
                        <ModelSelection
                            id="classicList"
                            selected={selectedPools(classic.monitored_models)}
                            onChange={monitored_models => changeClassic({ monitored_models })}
                        />
                    </>
                )}
                <Toggle
                    id="warmup"
                    label={t('prefs.account.warmup')}
                    description={t('prefs.account.warmupHint')}
                    checked={warmup.enabled}
                    disabled={quiet}
                    onChange={enabled =>
                        update(c => {
                            const next = { ...c.scheduled_warmup, enabled };
                            if (enabled && !next.monitored_models.length)
                                next.monitored_models = [...catalogue.values()];
                            return { ...c, scheduled_warmup: next };
                        })
                    }
                />
                {warmup.enabled && !quiet && (
                    <ModelSelection
                        id="warmList"
                        selected={warmup.monitored_models}
                        onChange={monitored_models =>
                            update(c => ({
                                ...c,
                                scheduled_warmup: { ...c.scheduled_warmup, monitored_models },
                            }))
                        }
                    />
                )}
                <Toggle
                    id="protect"
                    label={t('settings.quota_protection.title')}
                    description={t('prefs.account.protectHint')}
                    checked={protection.enabled}
                    onChange={enabled => changeProtection({ enabled })}
                />
                {protection.enabled && (
                    <>
                        <NumberField
                            id="protectLimit"
                            label={t('prefs.account.protectThreshold')}
                            description={t('prefs.account.protectThresholdHint')}
                            value={protection.threshold_percentage}
                            min={1}
                            max={99}
                            unit="%"
                            onChange={threshold_percentage => changeProtection({ threshold_percentage })}
                        />
                        <ModelSelection
                            id="protectList"
                            selected={protection.monitored_models}
                            onChange={monitored_models => changeProtection({ monitored_models })}
                        />
                    </>
                )}
                {windows && (
                    <>
                        <Toggle
                            id="wsl"
                            label={t('prefs.account.wsl')}
                            description={t('prefs.account.wslHint')}
                            checked={!!config.wsl_sync_enabled}
                            onChange={wsl_sync_enabled => update(c => ({ ...c, wsl_sync_enabled }))}
                        />
                        {config.wsl_sync_enabled && <WslHome value={config.wsl_custom_home ?? ''} />}
                    </>
                )}
            </Group>
        </>
    );
}
