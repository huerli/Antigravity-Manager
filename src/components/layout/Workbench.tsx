import { useRef, useLayoutEffect, type ReactNode } from 'react';
import { X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

export function Segments<T extends string>({
    label,
    options,
    value,
    onChange,
}: {
    label: string;
    options: readonly (readonly [T, ReactNode])[];
    value: T;
    onChange: (value: T) => void;
}) {
    return (
        <div className="ag-seg" role="group" aria-label={label}>
            {options.map(([key, text]) => (
                <button key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
                    {text}
                </button>
            ))}
        </div>
    );
}

export function Dialog({
    title,
    heading,
    actions,
    className = '',
    children,
    close,
    busy = false,
}: {
    title: string;
    heading?: ReactNode;
    actions?: ReactNode;
    className?: string;
    children: ReactNode;
    close: () => void;
    busy?: boolean;
}) {
    const ref = useRef<HTMLDialogElement>(null);
    const { t } = useTranslation();
    // Close while the dialog is still connected so the browser restores the trigger's focus.
    useLayoutEffect(() => {
        const el = ref.current!;
        el.showModal();
        return () => el.close();
    }, []);
    return (
        <dialog
            className={`ag-ui ag-modal ${className}`}
            aria-label={title}
            ref={ref}
            onCancel={(e) => {
                e.preventDefault();
                if (!busy) close();
            }}
            onClick={(e) => {
                if (e.target === e.currentTarget && !busy) {
                    const r = e.currentTarget.getBoundingClientRect();
                    if (
                        e.clientX < r.left ||
                        e.clientX > r.right ||
                        e.clientY < r.top ||
                        e.clientY > r.bottom
                    )
                        close();
                }
            }}
        >
            <div className="ag-line ag-dialoghead">
                {heading ?? <h2>{title}</h2>}
                {actions}
                <button className="ag-ico" disabled={busy} aria-label={t('common.close')} title={t('common.close')} onClick={close}>
                    <X size={16} />
                </button>
            </div>
            <div className="ag-modalcontent">{children}</div>
        </dialog>
    );
}
