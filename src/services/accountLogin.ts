import { listen } from '@tauri-apps/api/event';
import i18n from '../i18n';
import { isTauri } from '../utils/env';
import { request } from '../utils/request';
import {
    cancelOAuthLogin,
    completeOAuthLogin,
    openAccountLink,
    prepareOAuthUrl,
    type AddAccountProxyOptions,
} from './accountService';

export type LoginPrompt = { url: string; submit: (code: string) => void; blocked: boolean };
type Reply = 'callback' | 'timeout' | 'cancel' | { code: string };

// The Web callback returns to the same origin or the other spelling of the loopback host.
function localCallback(origin: string) {
    try {
        const source = new URL(origin);
        const local = (host: string) => ['127.0.0.1', 'localhost', '[::1]'].includes(host);
        return (
            source.protocol === location.protocol &&
            source.port === location.port &&
            local(source.hostname) &&
            local(location.hostname)
        );
    } catch {
        return false;
    }
}

// The backend has one pending flow. A fast reopen must wait for the previous cancellation.
let loginFinished = Promise.resolve();

export async function authorizeAccount(
    enterprise: boolean,
    proxy: AddAccountProxyOptions,
    signal: AbortSignal,
    onReady: (prompt: LoginPrompt | null) => void,
): Promise<string | undefined> {
    // Reserve the pop-up during the user gesture. Desktop uses the system browser.
    const desktop = isTauri();
    const popup = desktop ? null : window.open('about:blank', '_blank');
    const previous = loginFinished;
    let release!: () => void;
    loginFinished = new Promise<void>((resolve) => {
        release = resolve;
    });
    const cleanups: Array<() => void> = [];
    let started = false;
    let completed = false;
    try {
        if (popup) {
            const close = () => {
                if (!popup.closed) popup.close();
            };
            signal.addEventListener('abort', close, { once: true });
            cleanups.push(() => {
                signal.removeEventListener('abort', close);
                close();
            });
        }
        await previous;
        signal.throwIfAborted();
        started = true;
        const client = enterprise ? 'antigravity_gcp' : 'antigravity_enterprise';
        const url = await prepareOAuthUrl(client, proxy);
        signal.throwIfAborted();
        if (!url) throw new Error(i18n.t('accounts.add.oauth.error_no_url'));
        let finish!: (reply: Reply) => void;
        const response = new Promise<Reply>((resolve) => {
            finish = resolve;
        });
        const received = () => finish('callback');
        if (desktop) {
            cleanups.push(await listen('oauth-callback-received', received));
        } else {
            function message(event: MessageEvent) {
                if (
                    popup &&
                    event.source === popup &&
                    (event.origin === location.origin || localCallback(event.origin)) &&
                    event.data?.type === 'oauth-success'
                )
                    received();
            }
            window.addEventListener('message', message);
            cleanups.push(() => window.removeEventListener('message', message));
            if ('BroadcastChannel' in window) {
                // Some providers detach window.opener during sign-in.
                const channel = new BroadcastChannel('abv-oauth-channel');
                channel.onmessage = (event) => {
                    if (event.data?.type === 'oauth-success') received();
                };
                cleanups.push(() => channel.close());
            }
        }
        signal.throwIfAborted();
        const abort = () => finish('cancel');
        signal.addEventListener('abort', abort, { once: true });
        const timer = window.setTimeout(() => finish('timeout'), 5 * 60_000);
        cleanups.push(() => {
            window.clearTimeout(timer);
            signal.removeEventListener('abort', abort);
        });
        let blocked = false;
        try {
            if (desktop) await openAccountLink(url);
            else if (popup) popup.location.replace(url);
            else blocked = true;
        } catch {
            blocked = true;
        }
        signal.throwIfAborted();
        onReady({ url, submit: (code) => finish({ code }), blocked });
        const reply = await response;
        if (reply === 'cancel') return;
        if (reply === 'timeout') throw new Error(i18n.t('accounts.add.timeout'));
        signal.throwIfAborted();
        onReady(null);

        // A callback and a manual submission can race. Only the first one may exchange the code.
        let id: string | undefined;
        if (reply === 'callback') {
            if (desktop) id = (await completeOAuthLogin()).id;
            // The Web server already completed the exchange before posting the message.
        } else {
            const result = await request<{ id?: string; account?: { id: string } }>('submit_oauth_code', {
                code: reply.code,
                state: reply.code.includes('state=') ? undefined : new URL(url).searchParams.get('state'),
                ...proxy,
            });
            id = result.account?.id ?? result.id;
        }
        completed = true;
        return id;
    } finally {
        try {
            for (const cleanup of cleanups) cleanup();
            if (started && !completed) await cancelOAuthLogin().catch(() => {});
        } finally {
            release();
        }
    }
}
