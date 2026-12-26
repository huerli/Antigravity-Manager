import { extractGroupQuotaPercentage, findQuotaModel } from '../config/modelConfig';
import { getAccountTier, type Account } from '../types/account';
import { isAccountAbnormal } from './accountStatus';

export const models = ['Gemini', 'Claude'] as const;
export type Model = (typeof models)[number];
export type Period = '5h' | 'weekly' | 'weighted';
export const pct = (n: number | null) => (n === null ? '—' : n + '%');

function quotas(account: Account, model: Model) {
    const q = account.quota;
    if (
        model === 'Claude' &&
        !q?.models?.some(
            (m) =>
                /^(claude|gpt)/i.test(m.name) &&
                !/-disabled|_disabled$/i.test(m.name) &&
                !('disabled' in m && m.disabled),
        )
    )
        return { '5h': null, weekly: null };
    const group = model === 'Claude' ? 'claude' : 'gemini';
    return {
        '5h':
            extractGroupQuotaPercentage(q, group, '5h') ??
            findQuotaModel(q?.models, group === 'gemini' ? 'gemini-pro' : 'claude')?.percentage ??
            null,
        weekly: extractGroupQuotaPercentage(q, group, 'weekly'),
    };
}
export function describeAccount(account: Account) {
    return {
        account,
        tier: getAccountTier(account),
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
            period !== 'weighted'
                ? q[period]
                : q.weekly === null
                  ? q['5h']
                  : Math.min(q['5h'] ?? 100, q.weekly);
        if (n === null) continue;
        const w =
            period === 'weighted' ? { ultra: 2, pro: 1.5, plus: 1.25, free: 1, enterprise: 1 }[row.tier] : 1;
        total += n * w;
        weight += w;
    }
    return weight ? Math.round(total / weight) : null;
}

// Prefer two different accounts when both model families have a viable alternative.
export function recommend(pool: Row[]) {
    const rank = (row: Row, m: Model) => (row.tier === 'free' ? 0 : 1000) + (row[m]['5h'] ?? 0);
    const best = (m: Model) =>
        pool
            .filter((row) => (row[m]['5h'] ?? 0) > 0 && (row[m].weekly ?? 100) > 5)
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
