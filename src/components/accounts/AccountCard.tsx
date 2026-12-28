import { useEffect, useId, useState, type CSSProperties, type KeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, Clock3, LoaderCircle, Pin, RotateCw, Sparkles, Sun } from 'lucide-react';
import {
    cycleProgress,
    models,
    pct,
    quotaWindows,
    weeklyColor,
    type QuotaWindow,
    type Model,
    type Row,
} from '../../utils/accountOverview';
import { extractAccountDisplayName } from '../../utils/dashboardGreeting';
import { isValidationBlockActive } from '../../utils/accountStatus';
import { PriorityStamp, RecoveryStamp, type useAccountSort } from './AccountSort';
import type { useWorkspace } from './AccountWorkspace';

export function ModelIcon({ model }: { model: Model }) {
    return model === 'Gemini' ? (
        <Sparkles size={16} color="var(--blue)" />
    ) : (
        <Sun size={16} color="var(--coral)" />
    );
}

type Selection = { model: Model; period: QuotaWindow; pinned: boolean };

function CycleBar({ progress }: { progress: number | null }) {
    return (
        <span
            className={'ag-cycle' + (progress === null ? ' is-unknown' : progress === 100 ? ' is-due' : '')}
            aria-hidden="true"
        >
            {progress !== null && <i style={{ width: pct(progress) }} />}
        </span>
    );
}

function CycleInfo({
    row,
    selected,
    now,
    id,
    recovery = false,
}: {
    row: Row;
    selected: Selection;
    now: number;
    id: string;
    recovery?: boolean;
}) {
    const { t } = useTranslation();
    const { model, period } = selected;
    const value = row[model][period];
    const end = value?.resetTime;
    const progress = cycleProgress(period, end, now);
    const date = end ? new Date(end) : null;
    const minutes = end ? Math.ceil((end - now) / 60_000) : 0;
    const units = [Math.floor(minutes / 1440), Math.floor(minutes / 60) % 24, minutes % 60];
    const countdown = units.map((n, i) => (n > 0 ? n + t(`grid.cycleUnits.${i}`) : '')).join('');
    const pad = (n: number) => String(n).padStart(2, '0');
    const stamp =
        date &&
        `${pad(date.getMonth() + 1)}/${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
    if (row.weeklyOnly) {
        return (
            <span id={id} className={recovery ? 'ag-recovery' : 'ag-week-stamp'}>
                <span>
                    {selected.pinned ? <Pin size={12} /> : <Clock3 size={12} />}
                    {t('grid.weekReset')}
                </span>
                {date ? <time dateTime={date.toISOString()}>{stamp}</time> : <b>—</b>}
            </span>
        );
    }
    return (
        <span id={id} className="ag-cycle-info" data-model={model}>
            <CycleBar progress={progress} />
            <span>
                <span>
                    <b>
                        {model} · {period === '5h' ? '5h' : t('grid.weekQuota')}
                    </b>{' '}
                    {t('wb.remaining')} {pct(value?.percentage ?? null)}
                </span>
                {progress !== null && <span>{t('grid.cycleElapsed', { value: pct(progress) })}</span>}
            </span>
            {date ? (
                <span>
                    <time dateTime={date.toISOString()}>
                        <Clock3 size={12} />
                        <span className="ag-cycle-stamp">
                            {t('grid.cycleReset', { time: date.getFullYear() + '/' + stamp })}
                        </span>
                        <span className="ag-cycle-short">{t('grid.cycleReset', { time: stamp })}</span>
                    </time>
                    <b className={minutes > 0 ? 'ag-accent' : 'ag-green'}>
                        {minutes > 0 ? t('grid.cycleLeft', { time: countdown }) : t('grid.cycleDue')}
                    </b>
                </span>
            ) : (
                <span>{value ? t('grid.cycleUnknown') : t('accounts.no_data')}</span>
            )}
        </span>
    );
}

const colors = ['#6370ec', '#db8b47', '#2ca791', '#995cd2', '#4180cd'];
type CardProps = {
    row: Row;
    workspace: ReturnType<typeof useWorkspace>;
    order: ReturnType<typeof useAccountSort>;
    suggestion?: Model;
};
export function AccountCard({ row, workspace, order, suggestion }: CardProps) {
    const { t } = useTranslation();
    const { account, tier, abnormal, weeklyOnly } = row;
    const cardModels: readonly Model[] = weeklyOnly ? ['Gemini'] : models;
    const periods: readonly QuotaWindow[] = weeklyOnly ? ['weekly'] : quotaWindows;
    const priority = order.priorities.get(row);
    const { id, email, custom_label } = account;
    const { switching, failure, currentId, client, marked, selectCard, showDetails } = workspace;
    const name = extractAccountDisplayName(account) || email;
    const current = id === currentId;
    const pending = switching?.id === id;
    const failed = !current && !abnormal && failure?.id === id;
    const checked = marked?.has(id);
    const [selected, setSelected] = useState<Selection>();
    const infoId = useId();
    const inspecting =
        selected &&
        !marked &&
        !switching &&
        cardModels.includes(selected.model) &&
        periods.includes(selected.period);
    // Release the pin whenever the card's account context changes.
    useEffect(() => {
        setSelected(undefined);
    }, [!!marked, !!switching, client, tier]);
    function preview(model: Model, period: QuotaWindow) {
        setSelected((prev) => (prev?.pinned ? prev : { model, period, pinned: false }));
    }
    function moveBetweenPeriods(e: KeyboardEvent<HTMLButtonElement>) {
        if (e.key === 'Escape') {
            e.preventDefault();
            setSelected(undefined);
            return;
        }
        const vertical = e.key === 'ArrowUp' || e.key === 'ArrowDown';
        if (!vertical && e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
        e.preventDefault();
        const button = e.currentTarget;
        const group = button.closest('.ag-num');
        const candidates = (vertical ? group : group?.parentElement)?.querySelectorAll<HTMLButtonElement>(
            '.ag-period',
        );
        Array.from(candidates ?? [])
            .find((item) => item !== button && (vertical || item.dataset.period === button.dataset.period))
            ?.focus();
    }
    const classes = [
        'ag-choice-cell',
        weeklyOnly && 'ag-weekly-only',
        inspecting && !weeklyOnly && 'ag-inspecting',
        current && 'ag-active',
        abnormal && 'ag-restricted',
        pending && 'ag-pending',
        failed && 'ag-failed',
        checked && 'ag-marked',
    ]
        .filter(Boolean)
        .join(' ');
    const reason =
        abnormal && isValidationBlockActive(account)
            ? t('accounts.status.validation_required')
            : t('wb.abnormal');
    const state = pending
        ? t('grid.switching')
        : failed
          ? t('grid.retrySwitch')
          : abnormal
            ? reason
            : current
              ? t('grid.active')
              : t('wb.switch');
    const label = marked ? email : [client, email, state].join(' · ');
    const tail = pending ? (
        <>
            <LoaderCircle className="ag-spin" size={14} />
            {state}
        </>
    ) : failed ? (
        <>
            <RotateCw size={13} />
            {state}
        </>
    ) : abnormal ? (
        current ? (
            t('wb.current') + ' · ' + reason
        ) : (
            reason
        )
    ) : current ? (
        <>
            <Check size={14} />
            {state}
        </>
    ) : suggestion && cardModels.includes(suggestion) ? (
        <span className={suggestion === 'Claude' ? 'ag-claude' : ''}>
            {t('wb.suggest', { model: suggestion })}
        </span>
    ) : (
        <span className="ag-mut">{priority?.group ? t('grid.deprioritized') : t('wb.ok')}</span>
    );
    return (
        <div className={classes}>
            <button
                className="ag-choice-hit"
                title={failed ? failure.message : email}
                aria-label={label}
                aria-pressed={checked}
                aria-busy={pending}
                disabled={!marked && (current || abnormal || !!switching)}
                onClick={() => void selectCard(row)}
            />
            <div className="ag-choice-body">
                <span className="ag-card-top">
                    <span className="ag-identity ag-bar">
                        <span
                            className="ag-avatar"
                            style={
                                { '--av': colors[(name.charCodeAt(0) || 0) % colors.length] } as CSSProperties
                            }
                        >
                            {Array.from(name)[0]?.toUpperCase()}
                        </span>
                        <span className="ag-usertext">
                            <span className="ag-name">
                                <bdi>{name}</bdi>
                                <span className="ag-tier">{tier.toUpperCase()}</span>
                            </span>
                            <bdi className="ag-email" title={email}>
                                {email}
                            </bdi>
                            {custom_label && <span className="ag-dim break-all">{custom_label}</span>}
                        </span>
                    </span>
                    {weeklyOnly && inspecting ? (
                        <CycleInfo
                            id={infoId}
                            row={row}
                            selected={selected}
                            now={order.now}
                            recovery={order.sort.field === 'reset'}
                        />
                    ) : order.sort.field === 'reset' ? (
                        <RecoveryStamp next={order.recoveries.get(id)} now={order.now} />
                    ) : priority || weeklyOnly ? (
                        <PriorityStamp gemini={row.Gemini} now={order.now} weeklyOnly={weeklyOnly} />
                    ) : null}
                    {!weeklyOnly && inspecting && (selected.pinned || current) && (
                        <span className="ag-cycle-badge">
                            {selected.pinned ? <Pin size={12} /> : <Check size={12} />}
                            <span>{selected.pinned ? t('grid.cyclePinned') : t('grid.active')}</span>
                        </span>
                    )}
                </span>
                {marked && (
                    <span className="ag-checkmark" aria-hidden="true">
                        {checked && <Check size={14} />}
                    </span>
                )}
                <span
                    className="ag-numbers"
                    onPointerLeave={() => setSelected((s) => (s?.pinned ? s : undefined))}
                >
                    {cardModels.map((model) => (
                        <span key={model} className="ag-num" data-model={model}>
                            {!weeklyOnly && (
                                <span>
                                    <ModelIcon model={model} />
                                    {model}
                                </span>
                            )}
                            {periods.map((period) => {
                                const value = row[model][period];
                                const remaining = value?.percentage ?? null;
                                const progress = cycleProgress(period, value?.resetTime, order.now);
                                const sorted = !weeklyOnly && model === 'Gemini' && order.sort.field === period;
                                const active =
                                    inspecting && selected.model === model && selected.period === period;
                                const pinned = active && selected.pinned;
                                return (
                                    <button
                                        key={period}
                                        type="button"
                                        className={[
                                            'ag-period',
                                            !value && 'is-missing',
                                            sorted && 'is-sorted',
                                            active && 'is-preview',
                                        ]
                                            .filter(Boolean)
                                            .join(' ')}
                                        style={
                                            weeklyOnly
                                                ? ({ '--fill': weeklyColor(remaining) } as CSSProperties)
                                                : undefined
                                        }
                                        data-period={period}
                                        disabled={!!marked || !!switching}
                                        aria-label={[
                                            model,
                                            t(
                                                period === '5h'
                                                    ? 'accounts.quota_window_5h'
                                                    : 'accounts.quota_window_weekly',
                                            ),
                                            value
                                                ? t('wb.remaining') + ' ' + pct(remaining)
                                                : t('accounts.no_data'),
                                        ].join(' · ')}
                                        aria-pressed={!!pinned}
                                        aria-describedby={active ? infoId : undefined}
                                        onPointerEnter={(e) => {
                                            if (e.pointerType !== 'touch') preview(model, period);
                                        }}
                                        onFocus={() => preview(model, period)}
                                        onBlur={() => setSelected(undefined)}
                                        onKeyDown={moveBetweenPeriods}
                                        onClick={(e) => {
                                            e.currentTarget.focus({ preventScroll: true });
                                            setSelected(pinned ? undefined : { model, period, pinned: true });
                                        }}
                                    >
                                        <span className="ag-twin-label">
                                            {weeklyOnly && (
                                                <>
                                                    <ModelIcon model={model} />
                                                    {model}
                                                </>
                                            )}
                                            <small>{period === '5h' ? '5h' : t('grid.weekQuota')}</small>
                                            <b className={remaining === 0 ? 'ag-red' : ''}>
                                                {pct(remaining)}
                                            </b>
                                            {progress === 100 && (
                                                <small className="ag-green">{t('grid.cycleDue')}</small>
                                            )}
                                        </span>
                                        <span className="ag-meter" aria-hidden="true">
                                            {value && <i style={{ width: pct(remaining) }} />}
                                        </span>
                                        {!weeklyOnly && <CycleBar progress={progress} />}
                                    </button>
                                );
                            })}
                        </span>
                    ))}
                </span>
                {!weeklyOnly && inspecting && (
                    <CycleInfo id={infoId} row={row} selected={selected} now={order.now} />
                )}
                <span
                    role="status"
                    aria-atomic="true"
                    className={
                        'ag-tail ' + (failed || abnormal ? 'ag-red' : current ? 'ag-green' : 'ag-accent')
                    }
                >
                    {tail}
                </span>
            </div>
            {!marked && (
                <button
                    className="ag-link ag-small ag-more"
                    disabled={!!switching}
                    aria-label={(abnormal ? t('wb.handle') : t('wb.detail')) + ' · ' + email}
                    onClick={() => showDetails(id)}
                >
                    {t(abnormal ? 'wb.handle' : 'wb.detail')}
                    <ChevronRight size={13} />
                </button>
            )}
        </div>
    );
}
