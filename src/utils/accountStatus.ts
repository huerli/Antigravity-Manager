import type { Account } from '../types/account';

/** 验证锁是否仍在有效窗口内；0 / 缺失表示无明确截止时间。 */
export function isValidationBlockActive(
    account: Account,
    nowSeconds: number = Math.floor(Date.now() / 1000)
): boolean {
    if (!account.validation_blocked) return false;
    const until = account.validation_blocked_until;
    return until === undefined || until === null || until === 0 || until > nowSeconds;
}

/**
 * 账号是否受到上游风控、封禁、验证阻断或 403 锁定。
 *
 * 用于仪表盘风控细分统计（区分“手动/凭据停用”与“上游风控异常”）。
 * 403 代理锁可能尚未写入 quota.is_forbidden（例如旧数据或仅写入 proxy_disabled_reason），
 * 因此同时检查 proxy_disabled_reason。
 */
export function isAccountRestricted(account: Account): boolean {
    const reason = (account.proxy_disabled_reason ?? '').toLowerCase();
    return Boolean(
        account.banned ||
            isValidationBlockActive(account) ||
            account.quota?.is_forbidden ||
            (account.proxy_disabled &&
                (reason.startsWith('forbidden (403)') ||
                    reason.includes('403 forbidden') ||
                    reason.startsWith('banned:')))
    );
}

/**
 * 账号是否处于异常状态（凭据停用或受上游风控/403 限制）。
 *
 * 用于账号页「异常」筛选胶囊与全局异常状态判定；纯手动停用反代 (`proxy_disabled`)
 * 或配额保护不计入异常。
 */
export function isAccountAbnormal(account: Account): boolean {
    return Boolean(account.disabled || isAccountRestricted(account));
}
