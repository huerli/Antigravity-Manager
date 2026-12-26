import { useState, useEffect } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { Activity, RefreshCw } from 'lucide-react';
import { Segments } from '../components/layout/Workbench';
import { request } from '../utils/request';

type Point = { period: string; model_data: Record<string, number> };
const families = ['Gemini', 'Claude', 'other'] as const;
type Family = (typeof families)[number];
type Filter = 'all' | Family;

function sevenDays() {
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return Array.from({ length: 7 }, (_, i) => {
        const d = new Date(today);
        d.setDate(d.getDate() + i - 6);
        return {
            date: d,
            key: [
                d.getFullYear(),
                String(d.getMonth() + 1).padStart(2, '0'),
                String(d.getDate()).padStart(2, '0'),
            ].join('-'),
            Gemini: 0,
            Claude: 0,
            other: 0,
            all: 0,
        };
    });
}
export default function TokenStats() {
    const navigate = useNavigate();
    const { t, i18n } = useTranslation();
    const [days, setDays] = useState(sevenDays);
    const [filter, setFilter] = useState<Filter>('all');
    const [refresh, setRefresh] = useState(0);
    const [error, setError] = useState('');
    const [loading, setLoading] = useState(true);
    useEffect(() => {
        let disposed = false;
        const week = sevenDays();
        setLoading(true);
        request<Point[]>('get_token_stats_model_trend_daily', {
            days: 7,
            startTs: week[0].date.getTime() / 1000,
            viewMode: 'mapped',
        })
            .then((data) => {
                if (disposed) return;
                for (const point of data) {
                    const day = week.find((d) => d.key === point.period);
                    if (!day) continue;
                    for (const [model, n] of Object.entries(point.model_data)) {
                        const family: Family = /gemini/i.test(model)
                            ? 'Gemini'
                            : /claude/i.test(model)
                              ? 'Claude'
                              : 'other';
                        day[family] += n;
                        day.all += n;
                    }
                }
                setDays(week);
                setError('');
            })
            .catch((e) => {
                if (!disposed) setError(String(e));
            })
            .finally(() => {
                if (!disposed) setLoading(false);
            });
        return () => {
            disposed = true;
        };
    }, [refresh]);
    const max = Math.max(1, ...days.map((d) => d[filter]));
    const total = (f: Filter) => days.reduce((sum, d) => sum + d[f], 0).toLocaleString(i18n.language);
    const name = (f: Filter) => (f === 'all' || f === 'other' ? t('wb.' + f) : f);
    const compact = new Intl.NumberFormat(i18n.language, { notation: 'compact', maximumFractionDigits: 1 });
    return (
        <div className="ag-stage ag-ui">
            <div className="ag-head">
                <div className="ag-bar">
                    <h1>{t('nav.token_stats')}</h1>
                    <span className="ag-dim">{t('wb.lastWeek')}</span>
                </div>
                <div className="ag-bar">
                    <button
                        disabled={loading}
                        title={t('common.refresh')}
                        onClick={() => setRefresh((v) => v + 1)}
                    >
                        <RefreshCw size={15} />
                    </button>
                    <button onClick={() => navigate('/monitor')}>
                        <Activity size={15} />
                        {t('wb.logs')}
                    </button>
                </div>
            </div>
            <section className="ag-panel ag-inset ag-grid">
                <div className="ag-line ag-wrap">
                    <h2>{t('wb.trend')}</h2>
                    <Segments<Filter>
                        label={t('wb.trend')}
                        options={(['all', ...families] as const).map((f) => [f, name(f)])}
                        value={filter}
                        onChange={setFilter}
                    />
                </div>
                {loading || error ? (
                    <div className="ag-empty">{error || t('common.loading')}</div>
                ) : (
                    <>
                        <div className="ag-stack">
                            <span className="ag-dim">{t('wb.sum')}</span>
                            <strong className="ag-huge" aria-live="polite">
                                {total(filter)} Token
                            </strong>
                        </div>
                        <div className="ag-bars">
                            {days.map((d, i) => (
                                <div
                                    key={d.key}
                                    className="ag-day"
                                    title={d.key + ' · ' + d[filter].toLocaleString(i18n.language) + ' Token'}
                                >
                                    <span>{compact.format(d[filter])}</span>
                                    <i style={{ height: (70 * d[filter]) / max + '%' }} />
                                    <span className="ag-mut">
                                        {i === 6
                                            ? t('wb.today')
                                            : d.date.getMonth() + 1 + '/' + d.date.getDate()}
                                    </span>
                                </div>
                            ))}
                        </div>
                        <div>
                            {families
                                .filter((f) => filter === 'all' || filter === f)
                                .map((f) => (
                                    <div className="ag-entry" key={f}>
                                        <b>{name(f)}</b>
                                        <span>{total(f)} Token</span>
                                    </div>
                                ))}
                        </div>
                    </>
                )}
            </section>
        </div>
    );
}
