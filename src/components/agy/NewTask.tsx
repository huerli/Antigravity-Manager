import { useRef, useState } from 'react';
import { Send, SlidersHorizontal } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgyRun } from '../../hooks/useAgyTasks';
import { Directory, danger, input, muted, primary, secondary, tooLong } from './Controls';

export default function NewTask({ root, instance, ready, busy, run, configure, submitted }: {
    instance?: string | null;
    root: string;
    ready: boolean;
    busy: boolean;
    run: AgyRun;
    configure: () => void;
    submitted: () => void;
}) {
    const { t } = useTranslation();
    const [folder, setFolder] = useState<{ root: string; path: string }>();
    const workspace = folder?.root === root ? folder.path : root;
    const [task, setTask] = useState('');
    const [model, setModel] = useState('');
    const [timeout, setTimeoutSecs] = useState('600');
    const timeoutInput = useRef<HTMLInputElement>(null);
    const [expanded, setExpanded] = useState(false);
    const [error, setError] = useState('');
    const path = workspace.trim();
    const invalid = tooLong(task);
    const disabled = busy || !ready || !path || !task.trim() || invalid;

    async function submit() {
        if (disabled) return;
        setError('');
        try {
            if (await run('agy_submit', { instance: instance ?? undefined, workspace: path, task, model: model.trim() || undefined, timeout_secs: Number(timeout) })) {
                setTask('');
                submitted();
            }
        } catch (err) {
            setError(String(err));
        }
    }

    return (
        <form onSubmit={e => { e.preventDefault(); void submit(); }} className="p-3 space-y-2">
            <div className="flex justify-between items-center">
                <h2 className="font-semibold text-sm">{t('agy.new')}</h2>
                {instance && <span className="max-w-[55%] font-mono truncate text-blue-600 dark:text-blue-400" title={instance}>{instance}</span>}
                {!root && <button className="text-blue-600 dark:text-blue-400" type="button" onClick={configure}>{t('agy.addRoot')}</button>}
            </div>
            <Directory label={t('agy.workspace')} disabled={busy || !root} value={workspace} onChange={path => setFolder({ root, path })} />
            <textarea className={input + ' block resize-none h-24 xl:h-28'} aria-label={t('agy.prompt')} placeholder={t('agy.example')}
                onChange={e => setTask(e.target.value)} value={task} disabled={busy} required
                onKeyDown={e => {
                    if ((e.ctrlKey || e.metaKey) && e.key === 'Enter' && !e.nativeEvent.isComposing && !disabled) {
                        e.preventDefault();
                        e.currentTarget.form?.requestSubmit();
                    }
                }} />
            {expanded && <div className="grid grid-cols-[1fr_6.5rem] gap-2">
                <label className={muted}>{t('agy.model')}
                    <input className={input} value={model} onChange={e => setModel(e.target.value)} disabled={busy} placeholder={t('agy.defaultModel')} />
                </label>
                <label className={muted}>{t('agy.timeout')}
                    <input ref={timeoutInput} className={input} type="number" min="10" max="3600" required value={timeout}
                        onChange={e => setTimeoutSecs(e.target.value)} disabled={busy} />
                </label>
            </div>}
            {(error || invalid) && <p className={danger} role="alert">{invalid ? t('agy.tooLong') : error}</p>}
            <div className="flex justify-between items-center">
                <button type="button" className={secondary} aria-expanded={expanded}
                    onClick={() => { if (!expanded || timeoutInput.current?.reportValidity()) setExpanded(!expanded); }}>
                    <SlidersHorizontal size={14} />{t('agy.options')}
                </button>
                <button disabled={disabled} className={primary}><Send size={14} />{t('agy.submit')}</button>
            </div>
        </form>
    );
}
