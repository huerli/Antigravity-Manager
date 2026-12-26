use serde_json::Value;
use std::collections::HashMap;

/// Choose the first supported OS language when creating a new configuration.
/// Saved configurations keep their explicit language selection.
pub fn default_language() -> String {
    language_from_locales(sys_locale::get_locales()).to_string()
}

fn language_from_locales(locales: impl IntoIterator<Item = impl AsRef<str>>) -> &'static str {
    locales
        .into_iter()
        .find_map(|locale| supported_language(locale.as_ref()))
        .unwrap_or("en")
}

/// Normalize OS locale tags to the identifiers shared by the UI and tray menu.
fn supported_language(locale: &str) -> Option<&'static str> {
    let primary = locale.trim().split(['-', '_', '.', '@']).next()?;
    if primary.eq_ignore_ascii_case("zh") {
        Some("zh")
    } else if primary.eq_ignore_ascii_case("en") {
        Some("en")
    } else {
        None
    }
}

/// Normalize OS locale or application configured language tags to the canonical language keys
pub fn normalize_language(locale: &str) -> &'static str {
    supported_language(locale).unwrap_or("en")
}

/// Gateway error diagnostic texts and templates
#[derive(Debug, Clone)]
pub struct GatewayErrorStrings {
    pub label_diagnosis: &'static str,
    pub label_suggestion: &'static str,

    pub outdated_ua_missing_sig_title: &'static str,
    pub outdated_ua_missing_sig_diag: &'static str,
    pub outdated_ua_missing_sig_sug: &'static str,

    pub outdated_ua_low_ver_title: &'static str,
    pub outdated_ua_low_ver_diag: &'static str,
    pub outdated_ua_low_ver_sug: &'static str,

    pub model_pool_suspended_title: &'static str,
    pub model_pool_suspended_diag: &'static str,
    pub model_pool_suspended_sug: &'static str,

    pub account_forbidden_title: &'static str,
    pub account_forbidden_diag: &'static str,
    pub account_forbidden_sug: &'static str,

    pub all_accounts_limited_title: &'static str,
    pub all_accounts_limited_diag: &'static str,
    pub all_accounts_limited_sug: &'static str,

    pub no_available_accounts_title: &'static str,
    pub no_available_accounts_diag: &'static str,
    pub no_available_accounts_sug: &'static str,

    pub no_quota_accounts_title: &'static str,
    pub no_quota_accounts_diag: &'static str,
    pub no_quota_accounts_sug: &'static str,

    pub upstream_network_error_title: &'static str,
    pub upstream_network_error_diag: &'static str,
    pub upstream_network_error_sug: &'static str,

    pub model_not_found_title: &'static str,
    pub model_not_found_diag: &'static str,
    pub model_not_found_sug: &'static str,

    pub rate_limit_title: &'static str,
    pub rate_limit_diag: &'static str,
    pub rate_limit_sug: &'static str,

    pub upstream_error_title: &'static str,
    pub upstream_error_diag: &'static str,
    pub upstream_error_sug: &'static str,
}

pub static GW_ERR_ZH: GatewayErrorStrings = GatewayErrorStrings {
    label_diagnosis: "网关诊断:",
    label_suggestion: "建议:",
    outdated_ua_missing_sig_title: "【上游指纹门禁异常】",
    outdated_ua_missing_sig_diag: "上游接口拒绝访问模型 [{model}] (HTTP {status})。网关检测到当前出站 User-Agent [\"{ua}\"] 缺少官方 Hub 签名（格式为旧版 IDE 指纹）。Google Cloud Code 上游对新一代旗舰模型（如 Gemini 4 Argon 等）实施了严格的客户端指纹门禁，非 antigravity/hub/ 标准格式指纹会直接导致上游返回 404 (Requested entity was not found) 并触发网关全池账号保护性熔断。",
    outdated_ua_missing_sig_sug: "建议前往「API代理设置」将自定义 User-Agent 关闭（恢复官方内置默认指纹），或更新为现代 Hub 标准指纹（如 {recommended_ua}）。",
    outdated_ua_low_ver_title: "【上游指纹门禁异常】",
    outdated_ua_low_ver_diag: "上游接口拒绝访问模型 [{model}] (HTTP {status})。网关检测到当前出站 User-Agent [\"{ua}\"] 虽然具备官方 Hub 签名，但版本号 [{user_version}] 低于当前官方推荐默认基准 [{baseline_version}]。Google Cloud Code 上游对新一代旗舰模型（如 Gemini 4 Argon 等）实施了严格的客户端指纹门禁，过低版本指纹会导致上游返回 404 (Requested entity was not found) 并触发网关全池账号保护性熔断。",
    outdated_ua_low_ver_sug: "建议前往「API代理设置」将自定义 User-Agent 关闭（恢复官方内置默认指纹 {recommended_ua}），或升级版本号至官方推荐基准（{baseline_version} 及以上）后重试。",
    model_pool_suspended_title: "【模型全池临时熔断】",
    model_pool_suspended_diag: "网关本地账号池中所有可用账号在尝试调用模型 [{model}] 时均被上游拒绝并触发了临时保护性熔断 (HTTP 503，冷却 15 分钟)。可能原因：上游返回 404/403，账号缺少该模型访问权限（如未订阅对应套餐），或上游服务异常。",
    model_pool_suspended_sug: "请检查账号是否具备该模型的订阅资质与配额，或在「代理设置」中检查 User-Agent 是否正常。若触发熔断，请等待 15 分钟冷却结束后自动恢复。",
    account_forbidden_title: "【账号封禁/权限拒绝】[{model}]",
    account_forbidden_diag: "上游返回 HTTP 403 权限拒绝，账号疑似因违反服务条款被封禁（TOS_VIOLATION），网关已将其移出调度池。上游原始信息: {error}",
    account_forbidden_sug: "请到「账号管理」查看该账号的封禁原因，按提示提交申诉或重新授权后再启用；该账号在被解除封禁前不应参与调度。",
    all_accounts_limited_title: "【网关调度受限】",
    all_accounts_limited_diag: "网关本地账号池当前暂无可用账号或全部可用账号处于限流冷却中。调度详情: {error}",
    all_accounts_limited_sug: "请等待冷却结束（参考等待秒数），或在网关中添加更多正常账号。",
    no_available_accounts_title: "【当前无可用配额账号】[{model}]",
    no_available_accounts_diag: "模型 [{model}] 已被网关识别，但当前活跃代理池中没有支持或未停用该模型的可用配额账号（所属账号可能已关闭代理、被禁用或该模型处于冻结状态）。",
    no_available_accounts_sug: "请启用或导入具备模型 [{model}] 授权的账号，或在网关「自定义模型映射」中切换至当前可用的模型。",
    no_quota_accounts_title: "【模型全池配额耗尽】[{model}]",
    no_quota_accounts_diag: "模型 [{model}] 当前所有可用配额账号的剩余额度均已归零，网关已在入口门禁直接拒答，未向上游发送请求。",
    no_quota_accounts_sug: "请等待配额重置后重试、切换其他可用模型，或在网关中添加带有该模型额度的新账号。",
    upstream_network_error_title: "【网络请求异常（非服务端故障）】",
    upstream_network_error_diag: "请求上游接口时网络连接失败或未收到响应回报（非网关服务端故障，请排查网络或代理）：{error}",
    upstream_network_error_sug: "请检查系统代理、上游节点连通性或本地网络设置，确保能正常连接上游服务，并在「超时设置」中调整分阶段传输预算。",
    model_not_found_title: "【模型不存在】[{model}]",
    model_not_found_diag: "模型 [{model}] 在上游端点不存在，或当前绑定的账号暂未开通该模型的访问权限。",
    model_not_found_sug: "请核对模型名称，或在网关配置中的「自定义模型映射」将其重定向至可用模型（如 gemini-2.5-flash）。",
    rate_limit_title: "【上游限流 HTTP {status}】",
    rate_limit_diag: "模型 [{model}] 触发上游配额耗尽或频率限制。",
    rate_limit_sug: "请稍候自动恢复，或添加更多账号以分散并发请求。",
    upstream_error_title: "【上游错误 HTTP {status}】",
    upstream_error_diag: "调用上游模型 [{model}] 发生错误 (HTTP {status})。",
    upstream_error_sug: "请参考 upstream_error 中的详细字段排查原因。",
};

pub static GW_ERR_EN: GatewayErrorStrings = GatewayErrorStrings {
    label_diagnosis: "Gateway Diagnosis:",
    label_suggestion: "Suggestion:",
    outdated_ua_missing_sig_title: "[Upstream Fingerprint Gate Exception]",
    outdated_ua_missing_sig_diag: "Upstream service rejected access to model [{model}] (HTTP {status}). The gateway detected that current egress User-Agent [\"{ua}\"] lacks the official Hub signature (legacy IDE format). Google Cloud Code strictly enforces client fingerprint gating on flagship models like Gemini 4 Argon; non-Hub signatures result in HTTP 404 (Requested entity was not found) and trigger a protective circuit breaker for the entire account pool.",
    outdated_ua_missing_sig_sug: "We recommend going to \"API Proxy Settings\" to turn off custom User-Agent (restoring the official default fingerprint), or update to a modern Hub standard fingerprint (such as {recommended_ua}).",
    outdated_ua_low_ver_title: "[Upstream Fingerprint Gate Exception]",
    outdated_ua_low_ver_diag: "Upstream service rejected access to model [{model}] (HTTP {status}). Current egress User-Agent [\"{ua}\"] has an official Hub signature, but version [{user_version}] is lower than the official baseline [{baseline_version}]. Google Cloud Code strictly enforces client fingerprint gating on flagship models like Gemini 4 Argon; outdated versions trigger HTTP 404 (Requested entity was not found) and account pool circuit breaking.",
    outdated_ua_low_ver_sug: "We recommend turning off custom User-Agent in \"API Proxy Settings\" (restoring official default {recommended_ua}), or upgrading the version to the official baseline ({baseline_version} or higher) and retrying.",
    model_pool_suspended_title: "[Model Account Pool Suspended]",
    model_pool_suspended_diag: "All available accounts in the gateway pool were rejected by upstream when calling model [{model}], triggering a temporary protective circuit break (HTTP 503, 15-minute cooldown). Possible reasons: upstream returned 404/403, accounts lack access to this model, or upstream service error.",
    model_pool_suspended_sug: "Please verify that your accounts have active subscriptions/quotas for this model, or check User-Agent in Proxy Settings. When suspended, please wait for the 15-minute cooldown to auto-recover.",
    account_forbidden_title: "[Account Forbidden / Permission Denied] [{model}]",
    account_forbidden_diag: "Upstream returned HTTP 403 PERMISSION_DENIED. The account appears to be disabled for a Terms of Service violation (TOS_VIOLATION) and has been removed from the scheduling pool. Upstream message: {error}",
    account_forbidden_sug: "Open Account Management to review the ban reason, then appeal or re-authorize before enabling it again. This account must not be scheduled until the ban is lifted.",
    all_accounts_limited_title: "[Gateway Scheduling Limited]",
    all_accounts_limited_diag: "No accounts currently available in the local pool, or all accounts are in rate-limit cooldown. Details: {error}",
    all_accounts_limited_sug: "Please wait for cooldown to expire (see retry delay), or add more active accounts to the pool.",
    no_available_accounts_title: "[No Available Quota Accounts] [{model}]",
    no_available_accounts_diag: "Model [{model}] is recognized by the gateway, but no enabled account in the active proxy pool currently supports or authorizes it (matching accounts may be proxy-disabled, inactive, or model-frozen).",
    no_available_accounts_sug: "Please enable or import an account with access to [{model}], or switch to another available model in Custom Model Mapping.",
    no_quota_accounts_title: "[No Remaining Quota Accounts] [{model}]",
    no_quota_accounts_diag: "All active accounts supporting model [{model}] currently have 0% remaining quota. The request was rejected at the inbound gate without hitting upstream.",
    no_quota_accounts_sug: "Wait for quota reset, switch to another available model, or add more accounts with quota for [{model}].",
    upstream_network_error_title: "[Network Request Exception (Non-Server Fault)]",
    upstream_network_error_diag: "Network connection failed or no response received when sending request to upstream (not a gateway server fault, please check network or proxy): {error}",
    upstream_network_error_sug: "Please check system proxy, upstream connectivity, or local network settings to ensure proper connection, and adjust staged timeout budgets in Timeout Settings if needed.",
    model_not_found_title: "[Model Not Found] [{model}]",
    model_not_found_diag: "Model [{model}] does not exist on upstream endpoint, or the bound account lacks access permission.",
    model_not_found_sug: "Please verify model name, or redirect it to an available model in Custom Model Mapping (such as gemini-2.5-flash).",
    rate_limit_title: "[Upstream Rate Limit HTTP {status}]",
    rate_limit_diag: "Model [{model}] exceeded upstream quota or request rate limit.",
    rate_limit_sug: "Please wait for automatic recovery, or add more accounts to distribute concurrent requests.",
    upstream_error_title: "[Upstream Error HTTP {status}]",
    upstream_error_diag: "An error occurred while calling upstream model [{model}] (HTTP {status}).",
    upstream_error_sug: "Please inspect details in upstream_error to identify the root cause.",
};

/// Get gateway error localization texts based on language code
pub fn get_gateway_error_strings(lang: &str) -> &'static GatewayErrorStrings {
    match normalize_language(lang) {
        "zh" => &GW_ERR_ZH,
        _ => &GW_ERR_EN,
    }
}

/// Tray text structure
#[derive(Debug, Clone)]
pub struct TrayTexts {
    pub current: String,
    pub quota: String,
    pub switch_next: String,
    pub refresh_current: String,
    pub show_window: String,
    pub quit: String,
    pub no_account: String,
    pub unknown_quota: String,
    pub forbidden: String,
    pub lightweight_mode: String,
}

/// Load translations from JSON
fn load_translations(lang: &str) -> HashMap<String, String> {
    let json_content = match normalize_language(lang) {
        "zh" => include_str!("../../../src/locales/zh.json"),
        _ => include_str!("../../../src/locales/en.json"),
    };

    let v: Value = serde_json::from_str(json_content).unwrap_or_else(|_| serde_json::json!({}));

    let mut map = HashMap::new();

    if let Some(tray) = v.get("tray").and_then(|t| t.as_object()) {
        for (key, value) in tray {
            if let Some(s) = value.as_str() {
                map.insert(key.clone(), s.to_string());
            }
        }
    }

    map
}

/// Get tray texts (based on language)
pub fn get_tray_texts(lang: &str) -> TrayTexts {
    let t = load_translations(lang);

    TrayTexts {
        current: t
            .get("current")
            .cloned()
            .unwrap_or_else(|| "Current".to_string()),
        quota: t
            .get("quota")
            .cloned()
            .unwrap_or_else(|| "Quota".to_string()),
        switch_next: t
            .get("switch_next")
            .cloned()
            .unwrap_or_else(|| "Switch to Next Account".to_string()),
        refresh_current: t
            .get("refresh_current")
            .cloned()
            .unwrap_or_else(|| "Refresh Current Quota".to_string()),
        show_window: t
            .get("show_window")
            .cloned()
            .unwrap_or_else(|| "Show Main Window".to_string()),
        quit: t
            .get("quit")
            .cloned()
            .unwrap_or_else(|| "Quit Application".to_string()),
        no_account: t
            .get("no_account")
            .cloned()
            .unwrap_or_else(|| "No Account".to_string()),
        unknown_quota: t
            .get("unknown_quota")
            .cloned()
            .unwrap_or_else(|| "Unknown".to_string()),
        forbidden: t
            .get("forbidden")
            .cloned()
            .unwrap_or_else(|| "Account Forbidden".to_string()),
        lightweight_mode: t
            .get("lightweight_mode")
            .cloned()
            .unwrap_or_else(|| "Lightweight Mode".to_string()),
    }
}
