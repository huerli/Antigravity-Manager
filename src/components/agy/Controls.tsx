import { useState } from 'react';
import { Copy, FolderOpen } from 'lucide-react';
import { open } from '@tauri-apps/plugin-dialog';
import { useTranslation } from 'react-i18next';
import { copyToClipboard } from '../../utils/clipboard';
import type { InstanceStatus } from '../../hooks/useAgyTasks';
import { cn } from '../../utils/cn';

export const panel = 'bg-white dark:bg-base-100 rounded-lg border border-gray-200 dark:border-base-200';
export const muted = 'text-gray-500 dark:text-gray-400';
export const input = 'bg-gray-50 dark:bg-base-200 rounded-md border border-gray-200 dark:border-base-300 text-sm w-full min-w-0 px-2 py-1.5 focus:outline-none focus:ring-2 focus:ring-blue-500 disabled:opacity-60';
export const button = 'inline-flex gap-1.5 items-center justify-center rounded-md px-2.5 py-1.5 font-medium transition-colors disabled:opacity-50 disabled:cursor-not-allowed focus-visible:outline-blue-500';
export const primary = cn(button, 'bg-blue-600 enabled:hover:bg-blue-700 text-white');
export const secondary = cn(button, 'bg-gray-100 dark:bg-base-200 enabled:hover:bg-gray-200 dark:enabled:hover:bg-base-300');
export const dangerButton = cn(button, 'border border-rose-200 dark:border-rose-900/70 bg-rose-50 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 enabled:hover:bg-rose-100 dark:enabled:hover:bg-rose-950/70');
export const dangerSolid = cn(button, 'bg-rose-600 enabled:hover:bg-rose-700 text-white');
export const danger = 'text-rose-700 dark:text-rose-400 break-words';
export const tooLong = (task: string) => new TextEncoder().encode(task).length > 32768;

export function InstanceState({ status }: { status: InstanceStatus }) {
    const { t } = useTranslation();
    return (
        <span className={cn('inline-flex gap-1.5 items-center text-xs shrink-0', status === 'ready'
            ? 'text-emerald-700 dark:text-emerald-400' : status === 'unchecked' ? muted :
                status === 'busy' ? 'text-blue-700 dark:text-blue-400' : danger)}>
            <span aria-hidden className="rounded-full w-1.5 h-1.5 bg-current" />
            {t('agy.instanceStatus.' + status)}
        </span>
    );
}

export function Directory({ value, onChange, label, disabled, required = true }: {
    required?: boolean;
    value: string;
    onChange: (path: string) => void;
    label: string;
    disabled: boolean;
}) {
    const { t } = useTranslation();
    const [error, setError] = useState('');
    async function browse() {
        setError('');
        try {
            const path = await open({ title: label, directory: true, multiple: false });
            if (path) onChange(path);
        } catch (err) {
            setError(String(err));
        }
    }
    return (
        <div>
            <div className="flex gap-1.5">
                <input className={input} aria-label={label} title={value} placeholder={label} required={required} disabled={disabled}
                    value={value} onChange={e => onChange(e.target.value)} spellCheck={false} />
                <button type="button" className={secondary} disabled={disabled} title={t('agy.choose')}
                    aria-label={t('agy.choose')} onClick={browse}><FolderOpen size={16} /></button>
            </div>
            {error && <p className={danger} role="alert">{error}</p>}
        </div>
    );
}

export function CopyButton({ value, label }: { value: string; label: string }) {
    const { t } = useTranslation();
    const [result, setResult] = useState<boolean>();
    return (
        <button type="button" className={secondary} disabled={!value}
            onClick={async () => setResult(await copyToClipboard(value))}
            onBlur={() => setResult(undefined)} aria-live="polite">
            <Copy size={14} />{result === undefined ? label : t(result ? 'common.copied' : 'common.copy_failed')}
        </button>
    );
}
