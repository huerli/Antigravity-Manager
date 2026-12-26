import type { CSSProperties } from 'react';
import { useTranslation } from 'react-i18next';
import { Check, ChevronRight, LoaderCircle, RotateCw, Sparkles, Sun } from 'lucide-react';
import { models, pct, type Model, type Row } from '../../utils/accountOverview';
import { extractAccountDisplayName } from '../../utils/dashboardGreeting';
import { isValidationBlockActive } from '../../utils/accountStatus';
import { RecoveryStamp, type useAccountSort } from './AccountSort';
import type { useWorkspace } from './AccountWorkspace';

export function ModelIcon({ model }: { model: Model }) {
    return model === 'Gemini' ? (
        <Sparkles size={16} color="var(--blue)" />
    ) : (
        <Sun size={16} color="var(--coral)" />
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
    const { account, tier, abnormal } = row;
    const { id, email, custom_label } = account;
    const { switching, failure, currentId, client, marked, selectCard, showDetails } = workspace;
    const name = extractAccountDisplayName(account) || email;
    const current = id === currentId;
    const pending = switching?.id === id;
    const failed = !current && !abnormal && failure?.id === id;
    const checked = marked?.has(id);
    const classes = [
        'ag-choice-cell',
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
    ) : suggestion ? (
        <span className={suggestion === 'Claude' ? 'ag-claude' : ''}>
            {t('wb.suggest', { model: suggestion })}
        </span>
    ) : (
        <span className="ag-mut">{t('wb.ok')}</span>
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
            >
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
                    {order.sort.field === 'reset' && (
                        <RecoveryStamp next={order.recoveries.get(id)} now={order.now} />
                    )}
                </span>
                {marked && (
                    <span className="ag-checkmark" aria-hidden="true">
                        {checked && <Check size={14} />}
                    </span>
                )}
                <span className="ag-numbers">
                    {models.map((model) => (
                        <span key={model} className="ag-num">
                            <span>
                                <ModelIcon model={model} />
                                {model}
                            </span>
                            {(['5h', 'weekly'] as const).map((period) => {
                                const remaining = row[model][period]?.percentage ?? null;
                                const name = t(
                                    period === '5h'
                                        ? 'accounts.quota_window_5h'
                                        : 'accounts.quota_window_weekly',
                                );
                                const missing = remaining === null;
                                const sorted = model === 'Gemini' && order.sort.field === period;
                                return (
                                    <span
                                        key={period}
                                        className={
                                            'ag-period' +
                                            (missing ? ' is-missing' : '') +
                                            (sorted ? ' is-sorted' : '')
                                        }
                                        data-period={period}
                                        title={[
                                            model,
                                            name,
                                            missing
                                                ? t('accounts.no_data')
                                                : t('wb.remaining') + ' ' + pct(remaining),
                                        ].join(' · ')}
                                    >
                                        <span className="ag-twin-label">
                                            <small>{period === '5h' ? '5h' : t('grid.shortWeek')}</small>
                                            <b className={remaining === 0 ? 'ag-red' : ''}>
                                                {pct(remaining)}
                                            </b>
                                        </span>
                                        <span className="ag-meter" aria-hidden="true">
                                            {!missing && (
                                                <i
                                                    style={{
                                                        width: pct(remaining),
                                                        background:
                                                            model === 'Gemini'
                                                                ? 'var(--blue)'
                                                                : 'var(--coral)',
                                                    }}
                                                />
                                            )}
                                        </span>
                                    </span>
                                );
                            })}
                        </span>
                    ))}
                </span>
                <span
                    role="status"
                    aria-atomic="true"
                    className={
                        'ag-tail ' + (failed || abnormal ? 'ag-red' : current ? 'ag-green' : 'ag-accent')
                    }
                >
                    {tail}
                </span>
            </button>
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
