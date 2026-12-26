import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useNavigate } from 'react-router-dom';
import { listen } from '@tauri-apps/api/event';
import { ChartColumn, RefreshCw, ChevronRight, ChevronLeft } from 'lucide-react';
import { RequestDetailModal, type ProxyRequestLog } from '../components/proxy/RequestDetailModal';
import { Segments } from '../components/layout/Workbench';
import { showToast } from '../components/common/ToastContainer';
import { useConfigStore } from '../stores/useConfigStore';
import { request } from '../utils/request';
import { isTauri } from '../utils/env';
import { isProxySuccessStatus } from '../utils/httpStatus';

const limit = 20;
type Filter = 'requests' | 'success' | 'error';

function LogDetails({ log, close }: { log: ProxyRequestLog; close: () => void }) {
    const [detail, setDetail] = useState<ProxyRequestLog>();
    useEffect(() => {
        let disposed = false;
        request<ProxyRequestLog>('get_proxy_log_detail', { logId: log.id, log_id: log.id })
            .then((data) => {
                if (!disposed) setDetail(data ?? log);
            })
            .catch((e) => {
                if (!disposed) {
                    setDetail(log);
                    showToast(String(e), 'error');
                }
            });
        return () => {
            disposed = true;
        };
    }, [log]);
    return <RequestDetailModal log={detail ?? log} loadingDetail={!detail} onClose={close} />;
}

export default function Monitor() {
    const { t } = useTranslation();
    const navigate = useNavigate();
    const [filter, setFilter] = useState<Filter>('requests');
    const [selected, setSelected] = useState<ProxyRequestLog>();
    const [page, setPage] = useState(0);
    const [logs, setLogs] = useState<ProxyRequestLog[]>([]);
    const [count, setCount] = useState(0);
    const [refresh, setRefresh] = useState(0);
    const [error, setError] = useState('');
    const [saving, setSaving] = useState(false);
    const [loading, setLoading] = useState(false);
    const { config, mutateConfig } = useConfigStore();
    const enabled = config?.proxy?.enable_logging;
    async function toggle() {
        if (saving) return;
        setSaving(true);
        try {
            await mutateConfig(() => request('set_proxy_monitor_enabled', { enabled: !enabled }));
        } catch (e) {
            showToast(String(e), 'error');
        } finally {
            setSaving(false);
        }
    }
    useEffect(() => {
        let disposed = false,
            pending = false,
            queued = false;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const query = {
            filter: filter === 'success' ? 'status:success' : '',
            errorsOnly: filter === 'error',
        };
        async function load() {
            if (disposed) return;
            if (pending) {
                queued = true;
                return;
            }
            pending = true;
            try {
                const [data, total] = await Promise.all([
                    request<ProxyRequestLog[]>('get_proxy_logs_filtered', {
                        ...query,
                        limit,
                        offset: page * limit,
                    }),
                    request<number>('get_proxy_logs_count_filtered', query),
                ]);
                if (disposed) return;
                setLogs(data);
                setCount(total);
                setError('');
                if (page > 0 && page * limit >= total) setPage(0);
            } catch (e) {
                if (!disposed) setError(String(e));
            } finally {
                pending = false;
                if (!disposed) {
                    setLoading(false);
                    if (queued) {
                        queued = false;
                        schedule();
                    }
                }
            }
        }
        function schedule() {
            if (disposed || timer || document.hidden) return;
            timer = setTimeout(() => {
                timer = undefined;
                void load();
            }, 600);
        }
        setLoading(true);
        void load();
        const unlisten = isTauri() && enabled && page === 0 ? listen('proxy://request', schedule) : undefined;
        window.addEventListener('focus', schedule);
        return () => {
            disposed = true;
            clearTimeout(timer);
            window.removeEventListener('focus', schedule);
            void unlisten?.then((stop) => stop()).catch(console.error);
        };
    }, [page, filter, refresh, enabled]);
    const pages = Math.max(1, Math.ceil(count / limit));
    return (
        <div className="ag-stage">
            <div className="ag-ui">
                <div className="ag-head">
                    <h1>{t('wb.logs')}</h1>
                    <div className="ag-bar">
                        <button
                            title={t('common.refresh')}
                            disabled={loading}
                            onClick={() => setRefresh((v) => v + 1)}
                        >
                            <RefreshCw size={15} />
                        </button>
                        <button onClick={() => navigate('/token-stats')}>
                            <ChartColumn size={15} />
                            {t('nav.token_stats')}
                        </button>
                    </div>
                </div>
                <div className="ag-grid">
                    <div className="ag-panel ag-line ag-ptop ag-wrap">
                        <Segments<Filter>
                            label={t('wb.status')}
                            value={filter}
                            options={(['requests', 'success', 'error'] as const).map((k) => [
                                k,
                                t('wb.' + k),
                            ])}
                            onChange={(v) => {
                                setPage(0);
                                setFilter(v);
                            }}
                        />
                        <label className="ag-bar ag-small">
                            <input
                                type="checkbox"
                                className="ag-check"
                                checked={!!enabled}
                                disabled={saving || !config}
                                onChange={toggle}
                            />
                            {t('wb.logging')}
                        </label>
                    </div>
                    {enabled === false && <p className="ag-notice">{t('wb.disabled')}</p>}
                    <section className="ag-panel">
                        {error || loading || !logs.length ? (
                            <div className="ag-empty">
                                {error || t(loading ? 'common.loading' : 'wb.emptyLogs')}
                            </div>
                        ) : (
                            logs.map((log) => (
                                <div className="ag-entry ag-log" key={log.id}>
                                    <span className="ag-mono ag-mut">
                                        {new Date(log.timestamp).toLocaleTimeString([], { hour12: false })}
                                    </span>
                                    <span
                                        className={
                                            isProxySuccessStatus(log.status)
                                                ? 'ag-pill ag-good'
                                                : 'ag-pill ag-warn'
                                        }
                                    >
                                        {log.status}
                                    </span>
                                    <div className="ag-grow ag-stack">
                                        <b>{log.model || log.mapped_model || log.method}</b>
                                        <span className="ag-mono ag-mut">{log.url.split('?')[0]}</span>
                                    </div>
                                    <span className="ag-dim ag-smlhide">{log.duration} ms</span>
                                    <button className="ag-link" onClick={() => setSelected(log)}>
                                        {t('wb.detail')}
                                        <ChevronRight size={13} />
                                    </button>
                                </div>
                            ))
                        )}
                        {pages > 1 && (
                            <div className="ag-line ag-footline">
                                <button
                                    title={t('wb.prev')}
                                    disabled={!page || loading}
                                    onClick={() => setPage(page - 1)}
                                >
                                    <ChevronLeft size={14} />
                                </button>
                                {page + 1} / {pages}
                                <button
                                    title={t('wb.next')}
                                    disabled={page + 1 >= pages || loading}
                                    onClick={() => setPage(page + 1)}
                                >
                                    <ChevronRight size={14} />
                                </button>
                            </div>
                        )}
                    </section>
                </div>
            </div>
            {selected && <LogDetails log={selected} close={() => setSelected(undefined)} />}
        </div>
    );
}
