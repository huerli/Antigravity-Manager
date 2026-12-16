import { isValidElement, PureComponent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import Markdown, { type Components } from 'react-markdown';
import remarkBreaks from 'remark-breaks';
import remarkGfm from 'remark-gfm';
import { openUrl } from '@tauri-apps/plugin-opener';
import { showToast } from '../common/ToastContainer';
import { CopyButton } from './Controls';
import './TaskMarkdown.css';

function CodeBlock({ children }: { children?: ReactNode }) {
    const { t } = useTranslation();
    const code = isValidElement<{ className?: string; children?: string }>(children) ? children.props : null;
    const language = code?.className?.replace(/^language-/, '');
    return (
        <div className="rounded-lg border border-gray-200 dark:border-base-300 bg-gray-50 dark:bg-base-200 overflow-hidden">
            <div className="flex items-center justify-between gap-2 px-3 py-1 text-xs select-none">
                <span className="truncate font-mono text-gray-500 dark:text-gray-400">{language}</span>
                <CopyButton label={t('common.copy')} value={code?.children?.replace(/\n$/, '') ?? ''} />
            </div>
            <pre className="overflow-x-auto px-3 pb-3 text-[13px] leading-relaxed" tabIndex={0}>{children}</pre>
        </div>
    );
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
