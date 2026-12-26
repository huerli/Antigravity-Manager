import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import {
    ArrowLeftRight,
    ChevronRight,
    TriangleAlert,
    CircleHelp,
    Layers3,
    Monitor,
    Terminal,
    Sparkles,
    Sun,
    Users,
} from 'lucide-react';
import { Identity, Quota, useWorkspace } from '../components/accounts/AccountWorkspace';
import { Dialog, Segments } from '../components/layout/Workbench';
import {
    aggregate,
    models,
    pct,
    recommend,
    type Row,
    type Period,
    type Model,
} from '../utils/accountOverview';
import { isTauri } from '../utils/env';
import { loadAgySnapshot, type AgySnapshot } from '../hooks/useAgyTasks';

function ModelIcon({ model }: { model: Model }) {
    return model === 'Gemini' ? (
        <Sparkles size={16} color="var(--blue)" />
    ) : (
        <Sun size={16} color="var(--coral)" />
    );
}
function Gauge({ pool, model, period }: { pool: Row[]; model: Model; period: Period }) {
    const { t } = useTranslation();
    const value = aggregate(pool, model, period);
    const gemini = model === 'Gemini';
    const circle = {
        cx: 60,
        cy: 60,
        r: 46,
        pathLength: 100,
        fill: 'none',
        strokeWidth: 8,
        strokeLinecap: 'round',
        transform: 'rotate(126 60 60)',
    } as const;
    return (
        <div className="ag-metric ag-gauge">
            <div className="ag-dial">
                <svg viewBox="0 0 120 120" aria-hidden>
                    <defs>
                        <linearGradient id={model} x1="0" y1="0" x2="1" y2="1">
                            <stop stopColor={gemini ? '#7057f3' : '#ee7959'} />
                            <stop offset=".5" stopColor={gemini ? '#387bf2' : '#ec8450'} />
                            <stop offset="1" stopColor={gemini ? '#46bdea' : '#ffb16c'} />
                        </linearGradient>
                    </defs>
                    {Array.from({ length: 41 }, (_, i) => {
                        const filled = value !== null && i * 2.5 <= value;
                        return (
                            <path
                                key={i}
                                d={'M60 3v' + (i % 5 ? 2.6 : 4.4)}
                                transform={`rotate(${i * 7.2 - 144} 60 60)`}
                                stroke={filled ? (gemini ? 'var(--blue)' : 'var(--coral)') : 'var(--mut)'}
                                opacity={filled ? 0.66 : 0.34}
                                strokeWidth="1.25"
                            />
                        );
                    })}
                    <circle {...circle} stroke="var(--quiet)" strokeDasharray="80 100" />
                    {!!value && (
                        <circle
                            {...circle}
                            stroke={`url(#${model})`}
                            strokeDasharray={value * 0.8 + ' 100'}
                        />
                    )}
                </svg>
                <div className="ag-dialnum">
                    {value === null ? (
                        '—'
                    ) : (
                        <>
                            {value}
                            <small>%</small>
                        </>
                    )}
                    <span className="ag-dim">{t('wb.remaining')}</span>
                </div>
            </div>
            <div className="ag-modelstats">
                <div className="ag-bar">
                    <ModelIcon model={model} />
                    <strong>{model}</strong>
                </div>
                {(['5h', 'weekly'] as const).map((key) => (
                    <div key={key} className="ag-pair">
                        <span className="ag-mut">{t(key === '5h' ? 'wb.hour' : 'wb.day')}</span>
                        <b>{pct(aggregate(pool, model, key))}</b>
                    </div>
                ))}
            </div>
        </div>
    );
}

function AgyStatus() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [data, setData] = useState<AgySnapshot>();
    useEffect(() => {
        let disposed = false,
            pending = false;
        const refresh = async () => {
            if (document.hidden || pending) return;
            pending = true;
            try {
                const next = await loadAgySnapshot();
                if (!disposed) setData(next);
            } catch {
                if (!disposed) setData(undefined);
            } finally {
                pending = false;
            }
        };
        void refresh();
        window.addEventListener('focus', refresh);
        const timer = setInterval(refresh, 30000);
        return () => {
            disposed = true;
            clearInterval(timer);
            window.removeEventListener('focus', refresh);
        };
    }, []);
    return (
        <button className="ag-service" onClick={() => navigate('/agy')}>
            <span className="ag-tileicon">
                <Terminal size={18} />
            </span>
            <strong>{t('nav.agy')}</strong>
            <span className={data?.running ? 'ag-bar ag-green' : 'ag-bar ag-mut'}>
                <i className={data?.running ? 'ag-dot ag-on' : 'ag-dot'} />
                {!data ? '—' : t(data.running ? 'wb.ready' : 'wb.stopped')}
            </span>
            <span className="ag-grow" />
            {data?.running && (
                <span className="ag-small ag-mut">
                    {data.total_running} / {data.settings.concurrency}
                    {' · '}
                    {t('wb.queue', { count: data.total_queued })}
                </span>
            )}
            <ChevronRight size={15} />
        </button>
    );
}
export default function Dashboard() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const { rows, pool, current, choices, selector, open, header, dialog, all, client, loading, error } =
        useWorkspace();
    const [help, setHelp] = useState(false);
    const [period, setPeriod] = useState<Period>(() => {
        const key = localStorage.getItem('dashboard_quota_view');
        return key === 'weekly' || key === '5h' ? key : 'weighted';
    });
    const stamp = rows.reduce((time, r) => Math.max(time, r.account.quota?.last_updated ?? 0), 0);
    const problems = rows.length - pool.length;
    const best = recommend(choices);
    const suggested = Array.from(new Set(Object.values(best).filter(Boolean)));
    const markers = Math.min(rows.length, 24);
    function line(row: Row) {
        return (
            <div key={row.account.id} className="ag-acctrow">
                <Identity row={row} current={row === current} onClick={() => open('detail', row)} />
                {models.map((model) => (
                    <Quota key={model} model={model} row={row} recommended={best[model] === row} />
                ))}
                {row === current ? (
                    <button className="ag-switch" disabled={!choices.length} onClick={() => open('pick')}>
                        {t('wb.change')}
                    </button>
                ) : (
                    <button className="ag-soft ag-switch" onClick={() => open('switch', row)}>
                        <ArrowLeftRight size={13} />
                        {t('wb.switch')}
                    </button>
                )}
            </div>
        );
    }
    return (
        <div className="ag-ui ag-stage">
            {header(
                t('nav.dashboard'),
                stamp
                    ? t('wb.updated', {
                          time: new Date(stamp * 1000).toLocaleTimeString(undefined, {
                              hour: '2-digit',
                              minute: '2-digit',
                          }),
                      })
                    : '',
            )}
            <div className="ag-grid">
                <section className="ag-panel">
                    <div className="ag-line ag-ptop">
                        <h2 className="ag-title ag-aptitle">
                            <Layers3 size={17} />
                            {t('wb.pool')}
                            <button
                                className="ag-flat ag-help"
                                title={t('wb.help')}
                                onClick={() => setHelp(true)}
                            >
                                <CircleHelp size={14} />
                            </button>
                        </h2>
                        <Segments<Period>
                            label={t('wb.pool')}
                            value={period}
                            options={['weighted', 'rolling', 'week'].map((label, i) => [
                                (['weighted', '5h', 'weekly'] as const)[i],
                                t('wb.' + label),
                            ])}
                            onChange={(v) => {
                                setPeriod(v);
                                localStorage.setItem('dashboard_quota_view', v);
                            }}
                        />
                    </div>
                    <div className="ag-metrics">
                        <div className="ag-metric ag-health">
                            <div className="ag-count">
                                <strong>{pool.length}</strong>
                                <span className="ag-mut">/ {rows.length}</span>
                                <span className="ag-small">{t('wb.available')}</span>
                            </div>
                            <div className="ag-segments" aria-hidden>
                                {Array.from({ length: markers }, (_, i) => (
                                    <i
                                        key={i}
                                        className={
                                            i >= Math.floor((markers * pool.length) / rows.length)
                                                ? 'ag-wait'
                                                : ''
                                        }
                                    />
                                ))}
                            </div>
                            {problems ? (
                                <button
                                    className="ag-warn"
                                    onClick={() => navigate('/accounts', { state: { filter: 'abnormal' } })}
                                >
                                    <TriangleAlert size={14} />
                                    {t('wb.problems', { count: problems })}
                                    <ChevronRight size={13} />
                                </button>
                            ) : (
                                <button className="ag-link" onClick={() => navigate('/accounts')}>
                                    {rows.length ? t('wb.healthy') : t('nav.accounts')}
                                    <ChevronRight size={13} />
                                </button>
                            )}
                        </div>
                        {models.map((m) => (
                            <Gauge model={m} key={m} period={period} pool={pool} />
                        ))}
                    </div>
                </section>
                <section className="ag-panel">
                    <div className="ag-line ag-ptop ag-clienthead">
                        <h2 className="ag-title ag-aptitle">
                            <Monitor size={17} />
                            {t('wb.client')}
                        </h2>
                        {selector}
                    </div>
                    {rows.length ? (
                        <>
                            <div className="ag-acctrow ag-labels">
                                <span>{t('wb.currentBest')}</span>
                                {models.map((m) => (
                                    <span key={m} className="ag-bar">
                                        <ModelIcon model={m} />
                                        {m} · 5H
                                    </span>
                                ))}
                                <span>{t('wb.operations')}</span>
                            </div>
                            {current ? (
                                line(current)
                            ) : (
                                <div className="ag-entry ag-ruled">
                                    <span className="ag-mut">
                                        {client} {t('wb.unbound')}
                                    </span>
                                    <button
                                        className="ag-soft ag-smallbtn"
                                        disabled={!choices.length}
                                        onClick={() => open('pick')}
                                    >
                                        {t('wb.pick')}
                                    </button>
                                </div>
                            )}
                            {suggested.length ? (
                                suggested.map(line)
                            ) : (
                                <div className="ag-entry ag-ruled">
                                    <span className="ag-mut">{t('wb.none')}</span>
                                    {all}
                                </div>
                            )}
                        </>
                    ) : (
                        <div className="ag-empty">
                            <Users size={24} />
                            {error || t(loading ? 'common.loading' : 'wb.empty')}
                        </div>
                    )}
                </section>
                {isTauri() && <AgyStatus />}
            </div>
            {help && (
                <Dialog title={t('wb.help')} close={() => setHelp(false)}>
                    <p>{t('wb.explain')}</p>
                </Dialog>
            )}
            {dialog}
        </div>
    );
}
