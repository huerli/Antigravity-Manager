import { useEffect, useState, type ReactNode } from 'react';
import { Check, Copy, ExternalLink, RefreshCw } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { openAccountLink } from '../../services/accountService';
import { useAccountStore } from '../../stores/useAccountStore';
import { accountIssue } from '../../utils/accountIssue';
import { countdownParts, models, weeklyColor, type Allowance, type Row } from '../../utils/accountOverview';
import { copyToClipboard } from '../../utils/clipboard';
import { formatQuotaTime } from '../../utils/format';
import { Dialog } from '../layout/Workbench';
import './accountDialogs.css';

const circumference = 2 * Math.PI * 18;

function WeeklyReset({ end }: { end: number }) {
    const { t } = useTranslation();
    const [now, setNow] = useState(Date.now);
    useEffect(() => {
        if (end <= now) return;
        const timer = window.setTimeout(() => setNow(Date.now()), Math.min(end - now, 30_000));
        return () => window.clearTimeout(timer);
    }, [end, now]);
    const time = countdownParts(end, now)
        .map((n, i) => (n ? n + t(`grid.priorityUnits.${i}`) : ''))
        .join('');
    return <b>{end <= now ? t('grid.cycleDue') : t('grid.cycleLeft', { time })}</b>;
}

function QuotaRing({
    label,
    value,
    weeklyOnly = false,
}: {
    label?: string;
    value: Allowance | null;
    weeklyOnly?: boolean;
}) {
    const { t, i18n } = useTranslation();
    const left = value?.percentage;
    const reset = formatQuotaTime(value?.resetTime, i18n.language);
    const tint = weeklyOnly ? weeklyColor(left ?? null) : undefined;
    return (
        <div className="ag-allowance">
            <svg viewBox="0 0 44 44" aria-hidden="true" fill="none" strokeWidth="3.8">
                {left === undefined ? (
                    <>
                        <circle cx="22" cy="22" r="18" stroke="var(--line)" strokeDasharray="3 4" />
                        <path d="M17 22h10" stroke="var(--mut)" strokeWidth="1.6" strokeLinecap="round" />
                    </>
                ) : (
                    <>
                        <circle cx="22" cy="22" r="18" stroke="var(--line)" />
                        {left === 0 ? (
                            <circle
                                cx="22"
                                cy="22"
                                r="18"
                                stroke={tint ?? 'var(--warning)'}
                                strokeWidth="2"
                                strokeOpacity=".5"
                                strokeDasharray="2.5 3.5"
                            />
                        ) : (
                            <circle
                                cx="22"
                                cy="22"
                                r="18"
                                stroke={tint ?? (left <= 20 ? 'var(--warning)' : 'var(--ring-color)')}
                                strokeDasharray={circumference}
                                strokeDashoffset={circumference * (1 - left / 100)}
                                strokeLinecap="round"
                                transform="rotate(-90 22 22)"
                            />
                        )}
                    </>
                )}
            </svg>
            <div>
                {label && <span>{label}</span>}
                {left === undefined ? (
                    <div className="ag-noquota">— {t('accounts.no_data')}</div>
                ) : (
                    <>
                        <div className={left === 0 ? 'ag-balance ag-exhausted' : 'ag-balance'}>
                            {left > 0 && t('wb.remaining')}
                            <strong style={{ color: tint }}>{left}%</strong>
                            {left === 0 && t('accounts.details.exhausted')}
                        </div>
                        {weeklyOnly && value?.resetTime !== undefined && (
                            <WeeklyReset key={value.resetTime} end={value.resetTime} />
                        )}
                        {reset ? (
                            <span>{t('accounts.details.reset', { time: reset })}</span>
                        ) : (
                            weeklyOnly && <span>{t('grid.cycleUnknown')}</span>
                        )}
                    </>
                )}
            </div>
        </div>
    );
}

function AccountNotice({ row }: { row: Row }) {
    const { t } = useTranslation();
    const { verify, url, message, violation } = accountIssue(row.account);
    const [feedback, setFeedback] = useState<'copied' | 'failed'>();
    const action = t(verify ? 'accounts.click_to_verify' : 'accounts.go_to_appeal');
    const copy = t(verify ? 'accounts.copy_validation_url' : 'accounts.copy_appeal_url');
    async function openLink(url: string) {
        try {
            await openAccountLink(url);
        } catch {
            setFeedback('failed');
        }
    }
    return (
        <div className="ag-account-notice" role="alert">
            <h3>{t(verify ? 'accounts.status.validation_required' : 'accounts.details.suspended')}</h3>
            <p>
                {violation ? t('accounts.details.violation') : message || t('accounts.details.unavailable')}
            </p>
            {url && (
                <div className="ag-bar ag-wrap">
                    <button className="ag-soft" onClick={() => void openLink(url)}>
                        <ExternalLink size={13} /> {action}
                    </button>
                    <button
                        onClick={async () => setFeedback((await copyToClipboard(url)) ? 'copied' : 'failed')}
                    >
                        {feedback === 'copied' ? <Check size={13} /> : <Copy size={13} />}
                        {feedback === 'copied' ? t('common.copied') : copy}
                    </button>
                    {feedback === 'failed' && (
                        <input readOnly value={url} aria-label={copy} onFocus={(e) => e.target.select()} />
                    )}
                </div>
            )}
        </div>
    );
}

export default function AccountDetailsDialog({ row, onClose, children }: { row: Row; onClose: () => void; children: ReactNode }) {
    const { t, i18n } = useTranslation();
    const { account, abnormal } = row;
    const refresh = useAccountStore((s) => s.refreshQuota);
    const request = useAccountStore((s) => s.quotaRequests[account.id]);
    const busy = !!request?.pending;
    const listFailed = useAccountStore((s) => s.accountListFailed);
    const failed = request?.failedAt !== undefined || listFailed;
    const hasData = row.weeklyOnly
        ? !!row.Gemini.weekly
        : models.some((model) => row[model]['5h'] || row[model].weekly);
    const stamp = formatQuotaTime(account.quota?.last_updated, i18n.language);
    const title = t('accounts.details.title');
    const retry = failed || !hasData;
    const status = busy
        ? t('common.refreshing')
        : !failed && hasData && stamp
          ? t('wb.updated', { time: stamp })
          : '';
    const refreshLabel = t(retry ? 'common.retry' : 'wb.refresh');
    const reload = (
        <button
            className={retry ? 'ag-smallbtn' : 'ag-ico'}
            aria-label={refreshLabel}
            title={refreshLabel}
            disabled={busy}
            onClick={() => void refresh(account.id)}
        >
            <RefreshCw size={retry ? 14 : 16} className={busy ? 'ag-spin' : ''} />
            {retry && refreshLabel}
        </button>
    );
    return (
        <Dialog
            title={title}
            close={onClose}
            className="ag-account-dialog"
            heading={
                <div className="ag-quota-heading">
                    <h2>
                        <bdi title={account.email}>{account.email}</bdi>
                        <span className="ag-tier">{row.tier.toUpperCase()}</span>
                    </h2>
                    <div aria-live="polite">
                        {title}
                        {!abnormal && status && ' · ' + status}
                    </div>
                </div>
            }
            actions={!abnormal && (!retry || (row.weeklyOnly && !hasData && !failed)) && reload}
        >
            {abnormal ? (
                <AccountNotice row={row} />
            ) : !hasData && (!row.weeklyOnly || failed) ? (
                <div className="ag-account-notice" role="status">
                    <h3>{t(failed ? 'accounts.details.failed' : 'accounts.no_data')}</h3>
                    <p>{t(request?.timeout ? 'accounts.details.timeout' : 'accounts.details.unavailable')}</p>
                    {reload}
                </div>
            ) : (
                <>
                    {failed && (
                        <div className="ag-history" role="status">
                            <span>
                                {t(
                                    request?.timeout
                                        ? 'accounts.details.historyTimeout'
                                        : 'accounts.details.history',
                                )}{' '}
                                {stamp && <b>{stamp}</b>}
                            </span>
                            {reload}
                        </div>
                    )}
                    {row.weeklyOnly ? (
                        <section className="ag-quota-group ag-weekly-detail">
                            <h3>
                                <span aria-hidden="true">✦</span>
                                Gemini {t('grid.weekQuota')}
                            </h3>
                            <QuotaRing weeklyOnly value={row.Gemini.weekly} />
                        </section>
                    ) : (
                        <div>
                            {models.map((model) => (
                                <section className="ag-quota-group" key={model}>
                                    <h3>
                                        <span aria-hidden="true">{model === 'Gemini' ? '✦' : '✳'}</span>
                                        {model}
                                    </h3>
                                    <div className="ag-quota-pair">
                                        <QuotaRing
                                            label={t('accounts.quota_window_5h')}
                                            value={row[model]['5h']}
                                        />
                                        <QuotaRing
                                            label={t('accounts.quota_window_weekly')}
                                            value={row[model].weekly}
                                        />
                                    </div>
                                </section>
                            ))}
                        </div>
                    )}
                </>
            )}
            {children}
        </Dialog>
    );
}
