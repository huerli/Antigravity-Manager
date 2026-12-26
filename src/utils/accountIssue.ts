import type { Account } from '../types/account';
import { isValidationBlockActive } from './accountStatus';

const APPEAL_FORM = 'https://forms.gle/hGzM9MEUv2azZsrb9';

function actionUrl(value?: string): string | undefined {
    if (!value) return;
    try {
        const url = new URL(value);
        if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
    } catch {
        // Older snapshots may contain an incomplete link.
    }
}

// Older accounts only carry the reason as a string, sometimes with an embedded API error.
function parseReason(raw: string) {
    const start = raw.indexOf('{');
    const end = raw.lastIndexOf('}');
    if (start < 0 || end < start) return { message: raw };
    try {
        let data = JSON.parse(raw.slice(start, end + 1));
        if (typeof data?.error === 'string' && data.error.trim().startsWith('{'))
            data = JSON.parse(data.error);
        const error = data?.error ?? data;
        const details = Array.isArray(error?.details) ? error.details : [];
        type Detail = { metadata?: Record<string, string> };
        const field = (key: string) => details.find((item: Detail) => item?.metadata?.[key])?.metadata[key];
        const message = typeof error === 'string' ? error : (error?.message ?? details[0]?.message);
        return {
            message: typeof message === 'string' ? message : '',
            appeal: actionUrl(field('appeal_url')),
            validation: actionUrl(field('validation_url')),
        };
    } catch {
        return { message: raw.slice(0, start) };
    }
}

export function accountIssue(account: Account) {
    const raw =
        account.banned_reason ||
        account.validation_blocked_reason ||
        account.disabled_reason ||
        account.quota?.forbidden_reason ||
        account.proxy_disabled_reason ||
        '';
    const parsed = parseReason(raw);
    const banned = account.banned || /terms of service|tos_violation|banned:/i.test(raw);
    const appeal = actionUrl(account.ban_appeal_url) ?? parsed.appeal;
    const stored = actionUrl(account.validation_url);
    const validation =
        stored && !parsed.validation?.startsWith(stored) ? stored : (parsed.validation ?? stored);
    const verify =
        !banned &&
        !appeal &&
        !!(isValidationBlockActive(account) || validation || /verify your account/i.test(raw));
    const url = verify
        ? validation
        : (appeal ?? (banned || account.quota?.is_forbidden ? APPEAL_FORM : undefined));
    return {
        verify,
        url,
        violation: /violation of terms of service|tos_violation/i.test(parsed.message),
        message: parsed.message
            .replace(/https?:\/\/\S+/gi, '')
            .replace(/\s+/g, ' ')
            .trim(),
    };
}
