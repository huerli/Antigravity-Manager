import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronDown, CircleAlert, Copy, Globe, Loader2 } from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { authorizeAccount, type LoginPrompt } from '../../services/accountLogin';
import { addAccount, importFromDb, importFromCustomDb } from '../../services/accountService';
import { useAccountStore } from '../../stores/useAccountStore';
import type { ProxyPoolConfig } from '../../types/config';
import { copyToClipboard } from '../../utils/clipboard';
import { isTauri } from '../../utils/env';
import { request } from '../../utils/request';
import { Dialog, Segments } from '../layout/Workbench';
import './accountDialogs.css';

type Method = 'oauth' | 'token' | 'local';
type Result = {
    status: 'waiting' | 'cancelled' | 'failed' | 'success' | 'partial';
    method: Method;
    title: string;
    finalizing?: boolean;
    detail?: string;
    id?: string;
};
type NodeChoice = { id: string; name: string; enabled: boolean; healthy: boolean };

function GoogleMark() {
    return (
        <svg width="17" height="17" viewBox="0 0 24 24" aria-hidden="true">
            <path
                fill="#4285f4"
                d="M21.8 12.2c0-.7-.1-1.4-.2-2H12v3.8h5.5c-.2 1.2-.9 2.3-2 3v2.5h3.2c1.9-1.7 3.1-4.3 3.1-7.3z"
            />
            <path
                fill="#34a853"
                d="M12 22c2.7 0 5-.9 6.7-2.5l-3.2-2.5c-.9.6-2.1 1-3.5 1-2.7 0-5-1.8-5.8-4.3H2.9v2.6C4.6 19.7 8 22 12 22z"
            />
            <path fill="#fbbc05" d="M6.2 13.7a6 6 0 0 1 0-3.4V7.7H2.9A10 10 0 0 0 2.9 16.3z" />
            <path
                fill="#ea4335"
                d="M12 6c1.5 0 2.8.5 3.8 1.5l2.9-2.9C17 3 14.7 2 12 2 8 2 4.6 4.3 2.9 7.7l3.3 2.6C7 7.8 9.3 6 12 6z"
            />
        </svg>
    );
}

function LoginFallback({ prompt }: { prompt: LoginPrompt }) {
    const { t } = useTranslation();
    const [code, setCode] = useState('');
    const [copied, setCopied] = useState<boolean>();
    return (
        <details className="ag-login-fallback" open={prompt.blocked}>
            <summary>{t('accounts.add.fallback')}</summary>
            {prompt.blocked && <p>{t('accounts.add.oauth.popup_blocked')}</p>}
            <button onClick={async () => setCopied(await copyToClipboard(prompt.url))}>
                {copied ? <Check size={14} /> : <Copy size={14} />}
                {t(copied ? 'common.copied' : 'accounts.add.oauth.copy_link')}
            </button>
            {copied === false && (
                <input
                    aria-label={t('accounts.add.oauth.copy_link')}
                    readOnly
                    value={prompt.url}
                    onFocus={(e) => e.target.select()}
                />
            )}
            <form
                className="ag-bar"
                onSubmit={(e) => {
                    e.preventDefault();
                    if (code.trim()) prompt.submit(code.trim());
                }}
            >
                <input
                    className="ag-grow"
                    type="password"
                    autoComplete="off"
                    value={code}
                    aria-label={t('accounts.add.oauth.manual_placeholder')}
                    placeholder={t('accounts.add.oauth.manual_placeholder')}
                    onChange={(e) => setCode(e.target.value)}
                />
                <button type="submit" disabled={!code.trim()}>
                    {t('common.submit')}
                </button>
            </form>
        </details>
    );
}

function proxyName(name: string, url: string) {
    if (name?.trim()) return name.trim();
    try {
        return new URL(url).host;
    } catch {
        return '—';
    }
}

export default function AddAccountDialog({
    onClose,
    onViewQuota,
}: {
    onClose: () => void;
    onViewQuota: (id: string) => void;
}) {
    const { t } = useTranslation();
    const [enterprise, setEnterprise] = useState(false);
    const [nodes, setNodes] = useState<NodeChoice[]>([]);
    const [strict, setStrict] = useState<boolean>();
    const [proxyFailed, setProxyFailed] = useState(false);
    const [attempt, setAttempt] = useState(0);
    const [proxyId, setProxyId] = useState('');
    const [more, setMore] = useState(false);
    const [tab, setTab] = useState<'token' | 'local'>('token');
    const [source, setSource] = useState<'db' | 'file'>('db');
    const [tokens, setTokens] = useState('');
    const [prompt, setPrompt] = useState<LoginPrompt | null>(null);
    const [result, setResult] = useState<Result>();
    const active = useRef<AbortController | null>(null);
    const account = useAccountStore((s) =>
        result?.id ? s.accounts.find((a) => a.id === result.id) : undefined,
    );
    const waiting = result?.status === 'waiting';
    const cancellable = waiting && result.method === 'oauth' && !result.finalizing;

    useEffect(() => {
        let disposed = false;
        setProxyFailed(false);
        request<ProxyPoolConfig>('get_proxy_pool_config')
            .then((pool) => {
                if (disposed) return;
                setNodes(
                    (pool?.proxies ?? []).map((node) => ({
                        id: node.id,
                        name: proxyName(node.name, node.url),
                        enabled: node.enabled,
                        healthy: node.is_healthy,
                    })),
                );
                setStrict(!!pool?.strict_mode);
            })
            .catch(() => {
                if (!disposed) setProxyFailed(true);
            });
        return () => {
            disposed = true;
        };
    }, [attempt]);

    useEffect(
        () => () => {
            active.current?.abort();
            active.current = null;
        },
        [],
    );

    async function run(method: Method) {
        if (active.current) return;
        const controller = new AbortController();
        active.current = controller;
        const { signal } = controller;
        const proxy = { proxyId: proxyId || undefined, strictProxy: strict };
        const { accounts, fetchAccounts, fetchCurrentAccount } = useAccountStore.getState();
        const progress = (title: string, finalizing = false) =>
            setResult({ status: 'waiting', method, title, finalizing });
        const imported = new Set<string>();
        let failed = 0;
        try {
            if (method === 'oauth') {
                progress(t('accounts.add.oauth.btn_waiting'));
                const id = await authorizeAccount(enterprise, proxy, signal, (next) => {
                    setPrompt(next);
                    if (!next) progress(t('accounts.add.oauth.manual_submitting'), true);
                });
                if (id) imported.add(id);
            } else if (method === 'token') {
                const unique = [...new Set(tokens.match(/1\/\/[a-zA-Z0-9_-]+/g) ?? [])];
                if (!unique.length) throw new Error(t('accounts.add.token.error_token'));
                const retry: string[] = [];
                for (const [i, token] of unique.entries()) {
                    signal.throwIfAborted();
                    progress(
                        t('accounts.add.token.batch_progress', { current: i + 1, total: unique.length }),
                    );
                    try {
                        imported.add((await addAccount('', token, proxy)).id);
                    } catch {
                        retry.push(token);
                    }
                }
                failed = retry.length;
                if (!signal.aborted) setTokens(retry.join('\n'));
                if (!imported.size) throw new Error(t('accounts.add.token.batch_fail'));
            } else {
                progress(t('common.loading'));
                if (source === 'file') {
                    const path = await open({
                        multiple: false,
                        filters: [{ name: 'Antigravity', extensions: ['vscdb', 'db'] }],
                    });
                    if (!path || signal.aborted) {
                        if (!signal.aborted) setResult(undefined);
                        return;
                    }
                    imported.add((await importFromCustomDb(path)).id);
                } else {
                    for (const entry of await importFromDb()) imported.add(entry.id);
                }
                if (!imported.size) throw new Error(t('accounts.no_data'));
                await fetchCurrentAccount();
            }
            if (signal.aborted && !imported.size) return;
            await fetchAccounts(true);
            if (signal.aborted) return;
            if (method === 'oauth' && !imported.size) {
                const before = new Set(accounts.map((a) => a.id));
                const added = useAccountStore.getState().accounts.filter((a) => !before.has(a.id));
                if (added.length === 1) imported.add(added[0].id);
            }
            setResult({
                method,
                status: failed ? 'partial' : 'success',
                id: imported.size === 1 ? [...imported][0] : undefined,
                title: failed
                    ? t('accounts.add.token.batch_partial', { success: imported.size, fail: failed })
                    : imported.size > 1
                      ? t('accounts.add.token.batch_success', { count: imported.size })
                      : t('accounts.add.done'),
            });
        } catch (error) {
            if (signal.aborted && imported.size) await fetchAccounts(true);
            if (!signal.aborted)
                setResult({
                    method,
                    status: 'failed',
                    title: t(method === 'oauth' ? 'accounts.add.authFailed' : 'accounts.add.importFailed'),
                    detail: (error instanceof Error ? error.message : String(error))
                        .replace(/(?:https?:\/\/|1\/\/)[^\s]+/gi, '…')
                        .slice(0, 240),
                });
        } finally {
            if (active.current === controller) {
                active.current = null;
                setPrompt(null);
            }
        }
    }

    function cancel() {
        active.current?.abort();
        active.current = null;
        setPrompt(null);
        setResult({ method: 'oauth', status: 'cancelled', title: t('accounts.add.cancelled') });
    }

    return (
        <Dialog
            title={t('accounts.add_account')}
            close={onClose}
            className="ag-account-dialog ag-add-dialog"
            busy={waiting && !cancellable}
        >
            {result ? (
                <div
                    className={'ag-add-state ag-add-' + result.status}
                    role={result.status === 'failed' ? 'alert' : 'status'}
                >
                    <div className="ag-bar">
                        {waiting ? (
                            <Loader2 size={17} className="ag-spin" />
                        ) : result.status === 'success' ? (
                            <Check size={17} />
                        ) : (
                            <CircleAlert size={17} />
                        )}
                        <h3>{result.title}</h3>
                    </div>
                    {result.detail && <p>{result.detail}</p>}
                    {account && (
                        <p>
                            <bdi>{account.email}</bdi>
                        </p>
                    )}
                    {prompt && <LoginFallback prompt={prompt} />}
                    <div className="ag-bar ag-wrap">
                        {cancellable && <button onClick={cancel}>{t('common.cancel')}</button>}
                        {account && (
                            <button className="ag-main" onClick={() => onViewQuota(account.id)}>
                                {t('accounts.add.viewQuota')}
                            </button>
                        )}
                        {(result.status === 'failed' || result.status === 'partial') && (
                            <button className="ag-main" onClick={() => void run(result.method)}>
                                {t('common.retry')}
                            </button>
                        )}
                        {!waiting && (
                            <button onClick={() => setResult(undefined)}>
                                {t(result.status === 'success' ? 'accounts.add.another' : 'common.back')}
                            </button>
                        )}
                    </div>
                </div>
            ) : (
                <>
                    <div className="ag-login-card">
                        <div className="ag-login-row">
                            <div className="ag-bar">
                                <span className="ag-google-mark">
                                    <GoogleMark />
                                </span>
                                <div>
                                    <h3>{t('accounts.add.google')}</h3>
                                    <p>
                                        {t(
                                            isTauri()
                                                ? 'accounts.add.browser'
                                                : 'accounts.add.oauth.web_hint',
                                        )}
                                    </p>
                                </div>
                            </div>
                            <button
                                className="ag-main"
                                disabled={strict === undefined}
                                onClick={() => void run('oauth')}
                            >
                                {t('accounts.add.oauth.btn_start')}
                            </button>
                        </div>
                        <div className="ag-login-row">
                            <span>{t('accounts.add.kind')}</span>
                            <Segments
                                label={t('accounts.add.kind')}
                                value={enterprise ? 'enterprise' : 'personal'}
                                onChange={(value) => setEnterprise(value === 'enterprise')}
                                options={[
                                    ['personal', t('accounts.type.personal')],
                                    ['enterprise', t('accounts.type.enterprise')],
                                ]}
                            />
                        </div>
                    </div>
                    <div className="ag-proxy-choice">
                        <span className="ag-bar">
                            <Globe size={14} />
                            {t('accounts.add.proxy.label')}
                        </span>
                        {proxyFailed ? (
                            <span className="ag-bar" role="alert">
                                {t('common.load_failed')}
                                <button onClick={() => setAttempt((n) => n + 1)}>{t('common.retry')}</button>
                            </span>
                        ) : (
                            <select
                                aria-label={t('accounts.add.proxy.label')}
                                disabled={!nodes.length}
                                value={proxyId}
                                onChange={(e) => setProxyId(e.target.value)}
                            >
                                <option value="">{t('accounts.add.proxy.default_option')}</option>
                                {nodes.map((node) => (
                                    <option key={node.id} value={node.id} disabled={!node.enabled}>
                                        {node.name}
                                        {!node.enabled
                                            ? ' · ' + t('accounts.add.proxy.disabled_tag')
                                            : !node.healthy
                                              ? ' · ' + t('accounts.add.proxy.unhealthy_tag')
                                              : ''}
                                    </option>
                                ))}
                            </select>
                        )}
                    </div>
                    <button className="ag-more-imports" aria-expanded={more} onClick={() => setMore(!more)}>
                        {t('accounts.add.more')}
                        <ChevronDown size={15} />
                    </button>
                    {more && (
                        <div className="ag-import-options">
                            <Segments
                                label={t('accounts.add.more')}
                                value={tab}
                                onChange={setTab}
                                options={[
                                    ['token', 'Refresh Token'],
                                    ['local', t('accounts.add.local')],
                                ]}
                            />
                            {tab === 'token' ? (
                                <textarea
                                    rows={2}
                                    autoComplete="off"
                                    autoCapitalize="off"
                                    spellCheck={false}
                                    aria-label="Refresh Token"
                                    placeholder={t('accounts.add.token.hint')}
                                    value={tokens}
                                    onChange={(e) => setTokens(e.target.value)}
                                />
                            ) : (
                                <div className="ag-db-options">
                                    <button aria-pressed={source === 'db'} onClick={() => setSource('db')}>
                                        {t('accounts.add.import.btn_db')}
                                        <small>Antigravity</small>
                                    </button>
                                    {isTauri() && (
                                        <button
                                            aria-pressed={source === 'file'}
                                            onClick={() => setSource('file')}
                                        >
                                            {t('accounts.add.import.btn_custom_db')}
                                            <small>state.vscdb</small>
                                        </button>
                                    )}
                                </div>
                            )}
                            <button
                                className="ag-soft"
                                disabled={tab === 'token' && (!tokens.trim() || strict === undefined)}
                                onClick={() => void run(tab)}
                            >
                                {t('common.import')}
                            </button>
                        </div>
                    )}
                </>
            )}
        </Dialog>
    );
}
