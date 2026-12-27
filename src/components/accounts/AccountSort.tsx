import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ArrowDown, ArrowUp, ArrowUpDown, Clock3, Sparkles } from 'lucide-react';
import { formatQuotaTime } from '../../utils/format';
import { models, quotaWindows, type QuotaWindow, type Row } from '../../utils/accountOverview';
import type { ClientTarget } from '../../utils/dashboardGreeting';

const fields = ['default', 'reset', '5h', 'weekly'] as const;
type Field = (typeof fields)[number];
type Sort = { field: Field; ascending: boolean };
type Recovery = { time: number; period: QuotaWindow };
const preference = 'dashboard_gemini_sort';

function initialSort(): Sort {
    try {
        const [key, direction] = (localStorage.getItem(preference) ?? '').split('.');
        const field = fields.find((k) => k === key);
        if (field && (direction === 'asc' || direction === 'desc'))
            return { field, ascending: direction === 'asc' };
    } catch {
        /* Storage may be unavailable in a private browser. */
    }
    return { field: 'default', ascending: true };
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
    const [sort, setSort] = useState(initialSort);
    const [anchor, setAnchor] = useState<{ client: ClientTarget; id?: string }>();
    const [tick, setTick] = useState(0);
    const { field, ascending } = sort;
    // Pin the account visible when entering a client. Switching cards must not move
    // another account under the pointer, including when the client began unbound.
    useEffect(() => {
        if (!busy && rows.length && anchor?.client !== client) setAnchor({ client, id: currentId });
    }, [anchor, client, currentId, rows.length, busy]);
    const first = anchor?.client === client ? anchor.id : currentId;
    const now = useMemo(() => Date.now(), [rows, field, tick]);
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
    }, [rows, now, busy]);

    const ordered = useMemo(() => {
        if (field === 'default') {
            const pinned = rows.find((r) => r.account.id === first);
            return pinned ? [pinned, ...rows.filter((r) => r !== pinned)] : rows;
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
    }, [rows, first, field, ascending, recoveries]);

    function choose(key: Field) {
        const direction =
            field === key && key !== 'default' ? !ascending : key === 'reset' || key === 'default';
        setSort({ field: key, ascending: direction });
        try {
            localStorage.setItem(preference, key + (direction ? '.asc' : '.desc'));
        } catch {
            /* In-memory order still works. */
        }
    }
    return { ordered, recoveries, now, sort, choose };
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
    };
    const arrow = ascending ? <ArrowUp size={13} /> : <ArrowDown size={13} />;
    function hint(key: Field) {
        if (key === 'default') return t('grid.defaultSort');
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
                    {fields.map((key) => (
                        <button
                            key={key}
                            data-sort={key}
                            aria-pressed={field === key}
                            title={hint(key)}
                            aria-label={hint(key)}
                            disabled={disabled}
                            onClick={() => onChange(key)}
                        >
                            {names[key]}
                            {key !== 'default' && (field === key ? arrow : <ArrowUpDown size={13} />)}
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
                    {fields.map((key) => (
                        <option value={key} key={key}>
                            {key === 'default' ? t('grid.defaultSort') : 'Gemini ' + names[key]}
                        </option>
                    ))}
                </select>
                <button
                    disabled={disabled || field === 'default'}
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
