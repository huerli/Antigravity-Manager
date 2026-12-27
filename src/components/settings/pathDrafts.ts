import { useCallback, useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useConfigStore } from '../../stores/useConfigStore';
import type { AppConfig } from '../../types/config';
import { useSettingAction } from './Controls';

export type PathKey =
    | 'default_export_path'
    | 'antigravity_executable'
    | 'antigravity_cli_executable'
    | 'antigravity_ide_executable'
    | 'antigravity_args'
    | 'logPath';

type Drafts = Partial<Record<PathKey, { initial: string; value: string }>>;

// Quote arguments individually so a detected argument containing spaces stays
// one argument. These are argv values, never passed through a shell.
export function formatArgs(args: string[]) {
    return args.map(arg => (!arg || /[\s"]/.test(arg) ? JSON.stringify(arg) : arg)).join(' ');
}

function parseArgs(text: string, error: string): string[] {
    const args: string[] = [];
    let word = '';
    let quoted = false;
    let hasWord = false;
    for (let i = 0; i < text.length; ++i) {
        const ch = text[i];
        if (ch === '"') {
            quoted = !quoted;
        } else if (quoted && ch === '\\' && ['"', '\\'].includes(text[i + 1])) {
            word += text[++i];
        } else if (!quoted && /\s/.test(ch)) {
            if (hasWord) args.push(word);
            word = '';
            hasWord = false;
            continue;
        } else {
            word += ch;
        }
        hasWord = true;
    }
    if (quoted) throw new Error(error);
    if (hasWord) args.push(word);
    return args;
}

function read(config: AppConfig, key: PathKey): string {
    if (key === 'logPath') return config.proxy.debug_logging?.output_dir ?? '';
    if (key === 'antigravity_args') return formatArgs(config.antigravity_args ?? []);
    return config[key] ?? '';
}

export function usePathDrafts() {
    const { t } = useTranslation();
    const [drafts, setDrafts] = useState<Drafts>({});
    const { pending, run } = useSettingAction();
    const count = Object.keys(drafts).length;
    const update = useConfigStore(s => s.updateConfig);
    const edit = (config: AppConfig, key: PathKey, value: string) => {
        setDrafts(current => {
            const next = { ...current };
            if (value === read(config, key)) delete next[key];
            else next[key] = { initial: current[key]?.initial ?? read(config, key), value };
            return next;
        });
    };
    const save = useCallback(
        () =>
            run(async () => {
                await update(config => {
                    const next = { ...config };
                    for (const key of Object.keys(drafts) as PathKey[]) {
                        const { initial, value } = drafts[key]!;
                        const actual = read(config, key);
                        if (actual !== initial && actual !== value) throw new Error(t('prefs.conflict'));
                        if (key === 'antigravity_args') {
                            next.antigravity_args = parseArgs(value, t('prefs.quotes'));
                        } else if (key === 'logPath') {
                            next.proxy = {
                                ...config.proxy,
                                debug_logging: {
                                    enabled: false,
                                    ...config.proxy.debug_logging,
                                    output_dir: value.trim() || undefined,
                                },
                            };
                        } else {
                            next[key] = value.trim() || undefined;
                        }
                    }
                    return next;
                });
                // A picker that finished after this save began may have produced a newer draft.
                setDrafts(current => {
                    const left = { ...current };
                    for (const key of Object.keys(drafts) as PathKey[]) {
                        if (current[key] === drafts[key]) delete left[key];
                    }
                    return left;
                });
            }),
        [drafts, run, t, update],
    );

    useEffect(() => {
        if (!count) return;
        const onSave = (event: KeyboardEvent) => {
            if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 's') return;
            event.preventDefault();
            if (!document.querySelector('dialog[open]')) void save();
        };
        window.addEventListener('keydown', onSave);
        return () => window.removeEventListener('keydown', onSave);
    }, [count, save]);

    return {
        count,
        edit,
        pending,
        save,
        discard: () => setDrafts({}),
        dirty: (key: PathKey) => key in drafts,
        value: (config: AppConfig, key: PathKey) => drafts[key]?.value ?? read(config, key),
    };
}

export type PathDrafts = ReturnType<typeof usePathDrafts>;
