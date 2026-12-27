import { useRef, useState, type ReactNode } from 'react';
import { Check, LoaderCircle, type LucideIcon } from 'lucide-react';
import { useTranslation } from 'react-i18next';
import { showToast } from '../common/ToastContainer';

export function Group({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children: ReactNode }) {
    return (
        <section className="pref-group">
            <h2>
                <Icon size={15} />
                {title}
            </h2>
            <div className="ag-panel pref-panel">{children}</div>
        </section>
    );
}

interface Field {
    id: string;
    label: string;
    description?: string;
    disabled?: boolean;
}

export function Row({
    id,
    label,
    description,
    children,
    className = '',
    feedback,
}: Field & {
    children: ReactNode;
    className?: string;
    feedback?: ReactNode;
}) {
    return (
        <div className={`pref-row ${className}`}>
            <div className="pref-label">
                <span id={`label-${id}`}>{label}</span>
                {feedback}
                {description && (
                    <p className="pref-note" id={`desc-${id}`}>
                        {description}
                    </p>
                )}
            </div>
            <div className="pref-value">{children}</div>
        </div>
    );
}

// Keep pending feedback local to the setting. The config coordinator owns
// persistence, concurrent field merges and rollback.
export function useSettingAction() {
    const { t } = useTranslation();
    const writing = useRef(false);
    const [pending, setPending] = useState(false);
    const [saved, setSaved] = useState(0);
    const run = async (action: () => Promise<void> | void) => {
        if (writing.current) return;
        writing.current = true;
        setPending(true);
        try {
            await action();
            setSaved(n => n + 1);
        } catch (error) {
            setSaved(0);
            showToast(error instanceof Error ? error.message : String(error), 'error');
        } finally {
            writing.current = false;
            setPending(false);
        }
    };
    const feedback = pending ? (
        <LoaderCircle className="pref-busy" size={14} aria-label={t('prefs.saving')} />
    ) : saved ? (
        <span
            key={saved}
            className="pref-applied"
            role="status"
            aria-label={t('prefs.applied')}
            onAnimationEnd={() => setSaved(0)}
        >
            <Check size={14} />
        </span>
    ) : null;
    return { pending, run, feedback };
}

export function Toggle({
    id,
    label,
    description,
    disabled,
    checked,
    onChange,
}: Field & {
    checked: boolean;
    onChange: (value: boolean) => Promise<void>;
}) {
    const { pending, run, feedback } = useSettingAction();
    return (
        <Row id={id} label={label} description={description} feedback={feedback}>
            <button
                id={id}
                type="button"
                className="pref-switch"
                role="switch"
                aria-checked={checked}
                aria-labelledby={`label-${id}`}
                aria-describedby={description ? `desc-${id}` : undefined}
                disabled={disabled || pending}
                onClick={() => void run(() => onChange(!checked))}
            />
        </Row>
    );
}

export function NumberField({
    id,
    label,
    description,
    disabled,
    value,
    unit,
    min,
    max,
    onChange,
}: Field & {
    value: number;
    unit: string;
    min: number;
    max: number;
    onChange: (value: number) => Promise<void>;
}) {
    const { t } = useTranslation();
    const { pending, run, feedback } = useSettingAction();
    const [draft, setDraft] = useState<string>();
    const number = Number(draft);
    const invalid =
        draft !== undefined && (!draft.trim() || !Number.isInteger(number) || number < min || number > max);
    return (
        <Row id={id} label={label} description={description} className="pref-number-row" feedback={feedback}>
            <div className={`pref-number${invalid ? ' invalid' : ''}`}>
                <input
                    id={id}
                    type="number"
                    inputMode="numeric"
                    step={1}
                    min={min}
                    max={max}
                    disabled={disabled || pending}
                    aria-labelledby={`label-${id} unit-${id}`}
                    aria-invalid={invalid}
                    aria-describedby={invalid ? `error-${id}` : description ? `desc-${id}` : undefined}
                    value={draft ?? value}
                    onChange={event => setDraft(event.target.value)}
                    onKeyDown={event => {
                        if (event.key === 'Enter') event.currentTarget.blur();
                        if (event.key === 'Escape') setDraft(undefined);
                    }}
                    onBlur={() => {
                        if (draft === undefined || invalid) return;
                        setDraft(undefined);
                        if (number !== value) void run(() => onChange(number));
                    }}
                />
                <span id={`unit-${id}`}>{unit}</span>
            </div>
            {invalid && (
                <p id={`error-${id}`} className="pref-error" role="alert">
                    {t('prefs.range', { min, max })}
                </p>
            )}
        </Row>
    );
}
