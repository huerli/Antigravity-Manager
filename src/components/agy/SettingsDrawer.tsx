import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import type { AgyRun, AgySnapshot } from '../../hooks/useAgyTasks';
import { useAccountStore } from '../../stores/useAccountStore';
import { CopyButton, Directory, danger, input, muted, primary, secondary } from './Controls';

export default function SettingsDrawer({ data, busy, run, close }: {
    data: AgySnapshot;
    busy: boolean;
    run: AgyRun;
    close: () => void;
}) {
    const { t } = useTranslation();
    const dialog = useRef<HTMLDialogElement>(null);
    const email = useAccountStore(s => s.activeClients.agy_email);
    const [root, setRoot] = useState(data.settings.root);
    const [port, setPort] = useState(String(data.settings.port));
    const [concurrency, setConcurrency] = useState(data.settings.concurrency);
    const [error, setError] = useState('');
    const locked = data.settings.enabled || data.running;

    useEffect(() => {
        const node = dialog.current!;
        node.showModal();
        return () => node.close();
    }, []);

    async function enable() {
        setError('');
        try {
            if (await run('configure', { root: root.trim(), port: Number(port), concurrency, enabled: true })) close();
        } catch (err) {
            setError(String(err));
        }
    }

    return (
        <dialog ref={dialog} aria-labelledby="agy-settings" onCancel={e => { e.preventDefault(); if (!busy) close(); }}
            className="m-0 ml-auto h-full max-h-full w-full max-w-md p-5 bg-white dark:bg-base-100 text-gray-900 dark:text-base-content text-sm backdrop:bg-black/30 space-y-5 overflow-y-auto">
            <header className="flex justify-between items-center">
                <h2 id="agy-settings" className="font-semibold text-lg">{t('agy.configure')}</h2>
                <button className={secondary} disabled={busy} aria-label={t('common.close')} onClick={close}><X size={16} /></button>
            </header>
            <form className="space-y-3" onSubmit={e => { e.preventDefault(); void enable(); }}>
                <fieldset disabled={locked || busy} className="space-y-3">
                    <legend className="font-medium">{t('agy.root')}</legend>
                    <Directory value={root} onChange={setRoot} label={t('agy.rootHint')} disabled={locked || busy} />
                    <div className="grid grid-cols-2 gap-3">
                        <label>{t('agy.port')}
                            <input type="number" className={input} min="1024" max="65535" required value={port} onChange={e => setPort(e.target.value)} />
                        </label>
                        <label>{t('agy.concurrency')}
                            <select className={input} value={concurrency} onChange={e => setConcurrency(Number(e.target.value))}>
                                {[1, 2, 3, 4].map(n => <option key={n}>{n}</option>)}
                            </select>
                        </label>
                    </div>
                </fieldset>
                {!locked && Number(port) === 8045 && <p className={danger}>{t('agy.reserved')}</p>}
                <p className="text-xs leading-5 text-gray-600 dark:text-gray-300">{t('agy.safety')}</p>
                {error && <p role="alert" className={danger}>{error}</p>}
                {locked ? <p className={muted}>{t('agy.stopFirst')}</p> :
                    <button className={primary} disabled={busy || !root.trim() || Number(port) === 8045}>{t('agy.enable')}</button>}
            </form>
            <section className="space-y-2 border-t border-gray-200 dark:border-base-300 pt-4">
                <h3 className="font-semibold">{t('agy.connect')}</h3>
                <p className={muted}>{t('agy.instructions')}</p>
                <pre className="select-text rounded-md whitespace-pre-wrap break-all text-xs p-3 bg-gray-100 dark:bg-base-200">{data.command}</pre>
                <CopyButton value={data.command} label={t('agy.copyCommand')} />
            </section>
            <section className="space-y-2 border-t border-gray-200 dark:border-base-300 pt-4">
                <h3 className="font-semibold">Antigravity CLI</h3>
                <p className="break-all select-text">{data.cli || t('agy.missingCli')}</p>
                {email && <p>{t('agy.clientRecord', { email: email.slice(0, 1) + '•••@•••' })}</p>}
                <p className={muted}>{t('agy.accountNote')}</p>
            </section>
        </dialog>
    );
}
