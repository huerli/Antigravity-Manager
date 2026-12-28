import { useEffect, useId, useRef, useState } from 'react';
import { Braces, Check, ChevronDown, Copy, KeyRound, LoaderCircle } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { exportAccounts, type ExportAccountItem } from '../../services/accountService';
import type { Account } from '../../types/account';
import { copyToClipboard } from '../../utils/clipboard';

type Format = 'RT' | 'JSON';
type Selection = readonly Pick<Account, 'id' | 'email'>[];
type Feedback = 'reading' | 'missing' | 'readFailed' | 'writeFailed' | Format;

function formatCredentials(selection: Selection, items: ExportAccountItem[], format: Format) {
    // The exporter skips unreadable accounts. Never shift a line onto the wrong account.
    if (items.length !== selection.length) return;
    const credentials: ExportAccountItem[] = [];
    for (const [index, item] of items.entries()) {
        if (!item?.email || item.email !== selection[index].email) return;
        const token = item.refresh_token?.trim();
        if (!token || /[\r\n]/.test(token)) return;
        credentials.push({ email: item.email, refresh_token: token });
    }
    return format === 'RT'
        ? credentials.map((item) => item.refresh_token).join('\n')
        : JSON.stringify(credentials, null, 2);
}

export default function CopyCredentials({
    accounts,
    batch = false,
    disabled = false,
    onCopying,
}: {
    accounts: Selection;
    batch?: boolean;
    disabled?: boolean;
    onCopying?: (pending: boolean) => void;
}) {
    const { t } = useTranslation();
    const root = useRef<HTMLDivElement>(null);
    const toggle = useRef<HTMLButtonElement>(null);
    const request = useRef<AbortController | null>(null);
    const popupId = useId();
    const [open, setOpen] = useState(false);
    const [feedback, setFeedback] = useState<Feedback>();
    const pending = feedback === 'reading';
    const copied = feedback === 'RT' || feedback === 'JSON';
    const primary = batch ? 'JSON' : 'RT';
    const blocked = disabled || pending || !accounts.length;

    useEffect(() => () => request.current?.abort(), []);

    useEffect(() => {
        if (!copied) return;
        const timer = window.setTimeout(() => setFeedback(undefined), 2000);
        return () => window.clearTimeout(timer);
    }, [copied]);

    useEffect(() => {
        if (!open) return;
        function dismiss(event: Event) {
            if (!root.current?.contains(event.target as Node)) setOpen(false);
        }
        document.addEventListener('pointerdown', dismiss);
        document.addEventListener('focusin', dismiss);
        return () => {
            document.removeEventListener('pointerdown', dismiss);
            document.removeEventListener('focusin', dismiss);
        };
    }, [open]);

    async function copy(format: Format) {
        // An empty id list means "all accounts" to the backend.
        if (blocked || request.current || accounts.some((a) => !a.id)) return;
        setOpen(false);
        setFeedback('reading');
        onCopying?.(true);
        const controller = new AbortController();
        request.current = controller;
        const timeout = window.setTimeout(() => controller.abort(), 15000);
        try {
            const result = await exportAccounts(accounts.map((a) => a.id), controller.signal);
            window.clearTimeout(timeout);
            if (!root.current || controller.signal.aborted) return;
            const text = formatCredentials(accounts, result.accounts, format);
            if (!text) {
                setFeedback('missing');
                return;
            }
            const ok = await copyToClipboard(text, controller.signal);
            setFeedback(ok ? format : 'writeFailed');
        } catch {
            if (root.current) setFeedback('readFailed');
        } finally {
            window.clearTimeout(timeout);
            request.current = null;
            if (root.current) onCopying?.(false);
        }
    }

    return (
        <>
            <div
                ref={root}
                className="ag-credential-copy"
                onKeyDown={(event) => {
                    if (open && event.key === 'Escape') {
                        event.preventDefault();
                        setOpen(false);
                        toggle.current?.focus();
                    }
                }}
            >
                <button
                    className={copied ? 'ag-green' : ''}
                    disabled={blocked || copied}
                    aria-live="polite"
                    onClick={() => void copy(primary)}
                >
                    {pending ? (
                        <LoaderCircle size={14} className="ag-spin" />
                    ) : copied ? (
                        <Check size={14} />
                    ) : (
                        <Copy size={14} />
                    )}
                    {pending
                        ? t('credentials.reading')
                        : copied
                          ? t('credentials.copied', { format: feedback })
                          : t('credentials.copy', { format: primary })}
                </button>
                <button
                    ref={toggle}
                    aria-label={t('credentials.formats')}
                    aria-expanded={open}
                    aria-controls={popupId}
                    disabled={blocked}
                    onClick={() => {
                        toggle.current?.focus();
                        setOpen(!open);
                    }}
                >
                    <ChevronDown size={14} />
                </button>
                <div id={popupId} className="ag-copy-formats" hidden={!open}>
                    <button onClick={() => void copy('RT')}>
                        <KeyRound size={15} />
                        <span>
                            {t('credentials.copy', { format: 'RT' })}
                            <small>{t(batch ? 'credentials.lines' : 'credentials.token')}</small>
                        </span>
                    </button>
                    <button onClick={() => void copy('JSON')}>
                        <Braces size={15} />
                        <span>
                            {t('credentials.json')}
                            <small>{t('credentials.fields')}</small>
                        </span>
                    </button>
                </div>
            </div>
            {feedback && !pending && (!copied || batch) && (
                <p className={'ag-copy-feedback ' + (copied ? 'ag-green' : 'ag-red')} role="status">
                    {copied
                        ? t('credentials.count', { count: accounts.length, format: feedback })
                        : t('credentials.' + feedback)}
                </p>
            )}
        </>
    );
}
