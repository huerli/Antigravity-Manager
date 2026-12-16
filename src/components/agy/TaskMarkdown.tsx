import { isValidElement, PureComponent, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Markdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { openUrl } from '@tauri-apps/plugin-opener';
import { cn } from '../../utils/cn';
import { showToast } from '../common/ToastContainer';
import { canHighlight, highlightCode, isLanguageLoaded, loadLanguage, resolveLanguage } from './codeHighlight';
import { CopyButton } from './Controls';
import './TaskMarkdown.css';

function extractCodeText(node: ReactNode): string {
    if (typeof node === 'string') return node;
    if (typeof node === 'number') return String(node);
    if (Array.isArray(node)) return node.map(extractCodeText).join('');
    return '';
}

export function HighlightedCodeBlock({
    code,
    language = '',
    copyLabel,
    wrap = false,
    className,
    fallback,
}: {
    code: string;
    language?: string;
    copyLabel?: string;
    wrap?: boolean;
    className?: string;
    fallback?: ReactNode;
}) {
    const { t } = useTranslation();
    const lang = useMemo(() => resolveLanguage(language), [language]);
    const highlightable = canHighlight(lang, code);
    const [loadedLang, setLoadedLang] = useState<string | null>(() => (lang && isLanguageLoaded(lang) ? lang : null));

    useEffect(() => {
        if (!highlightable || !lang) return;
        if (isLanguageLoaded(lang)) {
            setLoadedLang(lang);
            return;
        }
        let cancelled = false;
        void loadLanguage(lang).then(ok => {
            if (!cancelled && ok) setLoadedLang(lang);
        });
        return () => {
            cancelled = true;
        };
    }, [highlightable, lang]);

    const tokens = useMemo(() => {
        if (!highlightable || !lang || (loadedLang !== lang && !isLanguageLoaded(lang))) return null;
        return highlightCode(lang, code);
    }, [highlightable, lang, loadedLang, code]);

    return (
        <div className={cn('agy-code-block rounded-lg border border-gray-200 dark:border-base-300 bg-[#f8fafc] dark:bg-[#12141a] overflow-hidden select-none', className)}>
            <div className="flex items-center justify-between gap-2 px-3 py-1.5 text-xs select-none border-b border-gray-200/80 dark:border-base-300/80 bg-gray-100/70 dark:bg-base-200/70">
                <span className="truncate font-mono text-[11px] font-medium text-gray-500 dark:text-gray-400">
                    {language || 'text'}
                </span>
                <CopyButton label={copyLabel ?? t('common.copy')} value={code} />
            </div>
            <pre
                className={cn(
                    'agy-code-pre select-text px-3.5 py-3 text-[13px] leading-relaxed',
                    wrap ? 'whitespace-pre-wrap break-all' : 'overflow-x-auto'
                )}
                tabIndex={0}
            >
                {tokens ? (
                    <code className={cn(language && `language-${language}`, wrap && 'agy-code-wrap')}>
                        {tokens.map((line, lineIndex) => (
                            <span key={lineIndex} className="agy-code-line">
                                {line.map((token, tokenIndex) => (
                                    <span key={tokenIndex} className="agy-code-token" style={token.htmlStyle as CSSProperties}>
                                        {token.content}
                                    </span>
                                ))}
                                {lineIndex < tokens.length - 1 ? '\n' : null}
                            </span>
                        ))}
                    </code>
                ) : (
                    fallback ?? <code className={cn(language && `language-${language}`, wrap && 'agy-code-wrap')}>{code}</code>
                )}
            </pre>
        </div>
    );
}

function CodeBlock({ children }: { children?: ReactNode }) {
    const code = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children.props : null;
    const match = /\blanguage-([^\s]+)/.exec(code?.className ?? '');
    const displayLang = match?.[1] ?? '';
    const source = useMemo(() => extractCodeText(code?.children).replace(/\n$/, ''), [code?.children]);
    return <HighlightedCodeBlock code={source} language={displayLang} fallback={children} />;
}

const components: Components = {
    pre: CodeBlock,
    table: ({ children }) => <div className="overflow-x-auto"><table>{children}</table></div>,
    // A model response must never trigger network requests or navigate the WebView.
    img: ({ alt, src }) => <span>{alt || src}</span>,
    a: ({ href, children }) => {
        if (!href || !/^https?:\/\//i.test(href)) return <>{children}</>;
        return (
            <a href={href} title={href} target="_blank" rel="noopener noreferrer"
                className="text-blue-600 dark:text-blue-400 underline underline-offset-2"
                onClick={event => {
                    event.preventDefault();
                    void openUrl(href).catch(err => showToast(String(err), 'error'));
                }}>{children}</a>
        );
    },
};

// Polling and follow-up edits should not reparse unchanged answers. Keep the
// source readable if an unusually complex answer exceeds the parser's limits.
export default class TaskMarkdown extends PureComponent<{ text: string }> {
    state = { failed: false };

    static getDerivedStateFromError() {
        return { failed: true };
    }

    render() {
        const { text } = this.props;
        if (!text) return null;
        if (this.state.failed) return <pre className="whitespace-pre-wrap">{text}</pre>;
        return (
            <div className="agy-markdown leading-relaxed">
                <Markdown remarkPlugins={[remarkGfm, remarkBreaks]} components={components}>{text}</Markdown>
            </div>
        );
    }
}
