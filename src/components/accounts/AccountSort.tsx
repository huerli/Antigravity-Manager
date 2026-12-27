import { useEffect, useMemo, useState, type RefObject } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowUp, ArrowUpDown, Clock3, Sparkles } from 'lucide-react';
import { formatQuotaTime } from '../../utils/format';
import { models, quotaWindows, type QuotaWindow, type Row } from '../../utils/accountOverview';
import type { ClientTarget } from '../../utils/dashboardGreeting';
import { dashboardView, rememberView, sortFields, type Sort } from './dashboardView';
import { useSegmentMotion } from './useSegmentMotion';

type Field = Sort['field'];
type Recovery = { time: number; period: QuotaWindow };
const weeklyPriorityWindow = 2 * 60 * 60_000;

function reversible(field: Field) {
    return field !== 'default' && field !== 'priority';
}

type Priority = { group: 0; weekly: number; short: number } | { group: 1 | 2 | 3 };

function usagePriority({ abnormal, Gemini }: Row, now: number): Priority {
    if (abnormal) return { group: 3 };
    const { '5h': short, weekly } = Gemini;
    if (short?.percentage === 0 || weekly?.percentage === 0) return { group: 2 };
    // A passed deadline does not guarantee that the server has replenished the quota.
    if (!short?.resetTime || !weekly?.resetTime || short.resetTime <= now || weekly.resetTime <= now)
        return { group: 1 };
    return { group: 0, weekly: weekly.resetTime, short: short.resetTime };
}

function comparePriority(a: Priority, b: Priority, cutoff: number) {
    if (a.group !== 0 || b.group !== 0) return a.group - b.group;
    // Only the sort keys share a deadline. The card still shows each actual reset.
    const weekly = Math.max(cutoff, a.weekly) - Math.max(cutoff, b.weekly);
    return weekly || a.short - b.short;
}

function nextRecovery(row: Row, now: number): Recovery | undefined {
    let next: Recovery | undefined;
    for (const period of quotaWindows) {
        const time = row.Gemini[period]?.resetTime;
        if (time && time > now && (!next || time < next.time)) next = { time, period };
    }
    return next;
}

export function useAccountSort(
    rows: Row[],
    client: ClientTarget,
    currentId: string | undefined,
    busy: boolean,
) {
    const [sort, setSort] = useState(dashboardView.sort);
    const [anchor, setAnchor] = useState<{ client: ClientTarget; id?: string }>();
    const [tick, setTick] = useState(0);
    const { field, ascending } = sort;
    // Pin the account visible when entering a client. Switching cards must not move
    // another account under the pointer, including when the client began unbound.
    useEffect(() => {
        if (!busy && rows.length && anchor?.client !== client) setAnchor({ client, id: currentId });
    }, [anchor, client, currentId, rows.length, busy]);
    const first = anchor?.client === client ? anchor.id : currentId;
    const now = useMemo(() => Date.now(), [rows, field, tick, busy]);
    const recoveries = useMemo(() => {
        const events = new Map<string, Recovery>();
        if (field === 'reset')
            for (const row of rows) {
                const event = nextRecovery(row, now);
                if (event) events.set(row.account.id, event);
            }
        return events;
    }, [rows, field, now]);

    // One clock for every card, independent of the selected sort. Stop when all windows expire.
    useEffect(() => {
        if (busy) return;
        let next = Infinity;
        for (const row of rows) {
            const weekly = row.Gemini.weekly?.resetTime;
            if (field === 'priority' && weekly && weekly - weeklyPriorityWindow > now)
                next = Math.min(next, weekly - weeklyPriorityWindow);
            for (const model of models) {
                for (const period of quotaWindows) {
                    const end = row[model][period]?.resetTime;
                    if (end && end > now) next = Math.min(next, end);
                }
            }
        }
        if (!Number.isFinite(next)) return;
        next = Math.min(next, now + 30_000 - (now % 30_000));
        const timer = window.setTimeout(() => setTick((n) => n + 1), Math.max(10, next - Date.now() + 10));
        return () => window.clearTimeout(timer);
    }, [rows, field, now, busy]);

    const priorities = useMemo(() => {
        const scores = new Map<Row, Priority>();
        if (field === 'priority')
            for (const row of rows) scores.set(row, usagePriority(row, now));
        return scores;
    }, [rows, field, now]);
    const ordered = useMemo(() => {
        if (field === 'default') {
            const pinned = rows.find((r) => r.account.id === first);
            return pinned ? [pinned, ...rows.filter((r) => r !== pinned)] : rows;
        }
        if (field === 'priority') {
            const cutoff = now + weeklyPriorityWindow;
            return [...rows].sort((a, b) => comparePriority(priorities.get(a)!, priorities.get(b)!, cutoff));
        }
        const value = (r: Row) =>
            field === 'reset' ? recoveries.get(r.account.id)?.time : r.Gemini[field]?.percentage;
        return [...rows].sort((a, b) => {
            const x = value(a),
                y = value(b);
            if (x === y) return 0;
            if (x === undefined) return 1;
            if (y === undefined) return -1;
            return ascending ? x - y : y - x;
        });
    }, [rows, first, field, ascending, recoveries, priorities, now]);

    function choose(key: Field) {
        if (field === key && !reversible(key)) return;
        const direction = field === key ? !ascending : !reversible(key) || key === 'reset';
        const next = { field: key, ascending: direction };
        rememberView({ sort: next });
        setSort(next);
    }
    return { ordered, recoveries, priorities, now, sort, choose };
}

export function useSortMotion(panel: RefObject<HTMLElement | null>, sort: Sort) {
    const capture = useSegmentMotion(panel, sort, '.ag-sort-marker', '.ag-choice-cell');
    return (key: Field) => {
        if (key !== sort.field || reversible(key)) capture();
    };
}

export function AccountSort({
    sort,
    onChange,
    disabled,
}: {
    sort: Sort;
    onChange: (key: Field) => void;
    disabled: boolean;
}) {
    const { t } = useTranslation();
    const { field, ascending } = sort;
    const names = {
        default: t('grid.default'),
        reset: t('grid.recovery'),
        '5h': t('grid.shortQuota'),
        weekly: t('grid.weekQuota'),
        priority: t('grid.priority'),
    };
    const arrow = (
        <ArrowUp size={13} className="ag-sort-arrow" data-direction={ascending ? 'asc' : 'desc'} />
    );
    function hint(key: Field) {
        if (key === 'default') return t('grid.defaultSort');
        if (key === 'priority') return t('grid.priority') + ' · ' + t('grid.priorityHint');
        const asc = key === field ? ascending : key === 'reset';
        const order =
            key === 'reset' ? (asc ? 'grid.soonest' : 'grid.latest') : asc ? 'grid.lowest' : 'grid.highest';
        return ['Gemini ' + names[key], t(order), key === field && t('grid.reverse')]
            .filter(Boolean)
            .join(' · ');
    }
    return (
        <>
            <div role="group" aria-label={t('grid.sort')} className="ag-sort">
                <span className="ag-sort-label">
                    <Sparkles size={14} />
                    {t('grid.sort')}
                </span>
                <div className="ag-seg">
                    {sortFields.map((key) => (
                        <button
                            key={key}
                            data-sort={key}
                            aria-pressed={field === key}
                            title={hint(key)}
                            aria-label={hint(key)}
                            disabled={disabled}
                            onClick={() => onChange(key)}
                        >
                            {field === key && <span aria-hidden="true" className="ag-sort-marker" />}
                            {names[key]}
                            {reversible(key) && (field === key ? arrow : <ArrowUpDown size={13} />)}
                        </button>
                    ))}
                </div>
            </div>
            <div className="ag-sort-compact" role="group" aria-label={t('grid.sort')}>
                <select
                    aria-label={t('grid.sort')}
                    title={hint(field)}
                    value={field}
                    disabled={disabled}
                    onChange={(e) => onChange(e.target.value as Field)}
                >
                    {sortFields.map((key) => (
                        <option value={key} key={key}>
                            {key === 'default' ? t('grid.defaultSort') : 'Gemini ' + names[key]}
                        </option>
                    ))}
                </select>
                <button
                    hidden={field === 'priority'}
                    disabled={disabled || !reversible(field)}
                    className="ag-sort-flip"
                    title={hint(field)}
                    aria-label={hint(field)}
                    onClick={() => onChange(field)}
                >
                    {field === 'default' ? <ArrowUpDown size={14} /> : arrow}
                </button>
            </div>
        </>
    );
}

export function PriorityStamp({ gemini, now }: { gemini: Row['Gemini']; now: number }) {
    const { t, i18n } = useTranslation();
    function countdown(label: string, end?: number) {
        if (!end || end <= now)
            return (
                <span>
                    {label}
                    <span>{end ? t('grid.cycleDue') : '—'}</span>
                </span>
            );
        const minutes = Math.ceil((end - now) / 60_000);
        const days = Math.floor(minutes / 1440);
        const hours = Math.floor(minutes / 60) % 24;
        const parts = [days, hours, days ? 0 : minutes % 60];
        const text = parts.map((n, i) => (n ? n + t(`grid.priorityUnits.${i}`) : '')).join('');
        const date = new Date(end);
        return (
            <span>
                {label}
                <time
                    dateTime={date.toISOString()}
                    aria-label={t('grid.cycleReset', { time: date.toLocaleString(i18n.language) })}
                >
                    {text}
                </time>
            </span>
        );
    }
    return (
        <span className="ag-priority">
            {countdown('7d', gemini.weekly?.resetTime)}
            {countdown('5h', gemini['5h']?.resetTime)}
        </span>
    );
}

export function RecoveryStamp({ next, now }: { next?: Recovery; now: number }) {
    const { t, i18n } = useTranslation();
    if (!next)
        return (
            <span className="ag-recovery is-unknown">
                <span>{t('grid.recovery')}</span>
                <b>—</b>
            </span>
        );
    const date = new Date(next.time);
    const lang = i18n.language;
    const period = t(next.period === '5h' ? 'grid.fiveReset' : 'grid.weekReset');
    return (
        <span
            className="ag-recovery"
            title={'Gemini ' + period + ' · ' + date.toLocaleString(lang)}
            data-cycle={next.period}
        >
            <span>
                <Clock3 size={12} />
                <span className="ag-reset-model">Gemini</span>
                {period}
            </span>
            <time dateTime={date.toISOString()}>
                {formatQuotaTime(date, lang, new Date(now), true)}
            </time>
        </span>
    );
}
