import { getAccountTier, type Account, type QuotaBucket } from '../types/account';
import { isAccountAbnormal } from './accountStatus';
import { parseFlexibleDate } from './format';
import {
    extractGemini4Codename,
    findQuotaModel,
    isDedicatedG4Group,
    isThirdPartyQuotaGroup,
} from './modelCategory';

export const models = ['Gemini', 'Claude'] as const;
export type Model = (typeof models)[number];
export const quotaWindows = ['5h', 'weekly'] as const;
export type QuotaWindow = (typeof quotaWindows)[number];
export type Period = QuotaWindow | 'weighted';
export const pct = (n: number | null) => (n === null ? '—' : n + '%');

export function weeklyColor(percentage: number | null) {
    if (percentage === null) return 'var(--mut)';
    return percentage <= 10 ? 'var(--bad)' : percentage <= 30 ? 'var(--warning)' : 'var(--good)';
}

export function countdownParts(end: number, now: number) {
    const minutes = Math.max(0, Math.ceil((end - now) / 60_000));
    const days = Math.floor(minutes / 1440);
    return [days, Math.floor(minutes / 60) % 24, days ? 0 : minutes % 60];
}

export interface Allowance {
    percentage: number;
    resetTime?: number;
}
type Windows = Record<QuotaWindow, Allowance | null>;

function allowance(percentage: number, raw?: string): Allowance {
    const time = parseFlexibleDate(String(raw ?? ''))?.getTime();
    return {
        percentage: Math.min(100, Math.max(0, Math.round(percentage))),
        resetTime: time && time > 0 ? time : undefined,
    };
}

export function cycleProgress(period: QuotaWindow, resetTime: number | undefined, now: number) {
    if (resetTime === undefined) return null;
    if (resetTime <= now) return 100;
    const duration = (period === 'weekly' ? 7 * 24 : 5) * 3600_000;
    // Only the end is supplied. Keep the estimate below 100 until the actual deadline.
    return Math.max(0, Math.min(99.9, Math.round((1 - (resetTime - now) / duration) * 1000) / 10));
}

// Keep a window's value and reset together. A missing window is not an exhausted one.
function readBucket(buckets: QuotaBucket[], period: QuotaWindow): Allowance | null {
    const pattern = period === 'weekly' ? /week|7d/i : /5h|hour/i;
    const bucket = buckets.find(
        (b) => pattern.test(b.window + ' ' + b.bucket_id) && Number.isFinite(b.remaining_fraction),
    );
    return bucket ? allowance(bucket.remaining_fraction * 100, bucket.reset_time) : null;
}

function quotas(account: Account, model: Model): Windows {
    const catalog = account.quota?.models ?? [];
    const groups = account.quota?.quota_groups;
    const active = catalog.filter(
        (m) => !/-disabled|_disabled$/i.test(m.name) && !('disabled' in m && m.disabled),
    );
    const thirdParty = model === 'Claude';
    const empty = { '5h': null, weekly: null };
    // A disabled Claude catalog can still include a stale 3P quota group.
    if (thirdParty && catalog.length && !active.some((m) => /^(claude|gpt)/i.test(m.name))) return empty;

    if (groups?.length) {
        const names = active.map((m) => extractGemini4Codename(m.name)).filter((v): v is string => !!v);
        const buckets = groups
            .filter((g) => !isDedicatedG4Group(g, names) && isThirdPartyQuotaGroup(g) === thirdParty)
            .flatMap((g) => g.buckets ?? []);
        return { '5h': readBucket(buckets, '5h'), weekly: readBucket(buckets, 'weekly') };
    }

    // Legacy model-only snapshots do not have a second independent quota window.
    const fallback =
        findQuotaModel(active, thirdParty ? 'claude' : 'gemini-pro') ??
        (!thirdParty ? findQuotaModel(active, 'gemini-flash') : undefined);
    if (!fallback || !Number.isFinite(fallback.percentage)) return empty;
    const value = allowance(fallback.percentage, fallback.reset_time);
    const reset = value.resetTime;
    const recorded = account.quota?.last_updated ? account.quota.last_updated * 1000 : Date.now();
    const weekly = getAccountTier(account) === 'free' || (reset && reset - recorded > 6 * 3600_000);
    return weekly ? { '5h': null, weekly: value } : { '5h': value, weekly: null };
}
export function describeAccount(account: Account) {
    const tier = getAccountTier(account);
    return {
        account,
        tier,
        // Presentation only. Keep the server's original windows for pool statistics.
        weeklyOnly: tier === 'plus' || tier === 'free',
        abnormal: isAccountAbnormal(account),
        Gemini: quotas(account, 'Gemini'),
        Claude: quotas(account, 'Claude'),
    };
}
export type Row = ReturnType<typeof describeAccount>;

export function aggregate(pool: Row[], model: Model, period: Period) {
    let total = 0,
        weight = 0;
    for (const row of pool) {
        const q = row[model];
        const n =
            period === 'weighted'
                ? q.weekly
                    ? Math.min(q['5h']?.percentage ?? 100, q.weekly.percentage)
                    : q['5h']?.percentage
                : q[period]?.percentage;
        if (n === undefined) continue;
        const w =
            period === 'weighted' ? { ultra: 2, pro: 1.5, plus: 1.25, free: 1, enterprise: 1 }[row.tier] : 1;
        total += n * w;
        weight += w;
    }
    return weight ? Math.round(total / weight) : null;
}

// Prefer two different accounts when both model families have a viable alternative.
export function recommend(pool: Row[]) {
    const rank = (row: Row, m: Model) => (row.tier === 'free' ? 0 : 1000) + (row[m]['5h']?.percentage ?? 0);
    const best = (m: Model) =>
        pool
            .filter((row) => (row[m]['5h']?.percentage ?? 0) > 0 && (row[m].weekly?.percentage ?? 100) > 5)
            .sort((a, b) => rank(b, m) - rank(a, m));
    const g = best('Gemini'),
        c = best('Claude');
    if (g.length && g[0] === c[0]) {
        if (
            c[1] &&
            (!g[1] ||
                rank(g[0], 'Gemini') + rank(c[1], 'Claude') >= rank(g[1], 'Gemini') + rank(c[0], 'Claude'))
        )
            c.shift();
        else if (g[1]) g.shift();
    }
    return { Gemini: g[0], Claude: c[0] };
}
