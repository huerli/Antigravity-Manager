use crate::models::{Account, ActiveClientsStatus, QuotaData};
use crate::modules::{account, config, logger, process};
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet};
use std::sync::Mutex;
use std::time::Instant;

/// 自动热切换防抖/冷却时间：60 秒（按目标客户端独立计冷却）
const AUTO_SWITCH_COOLDOWN_SECS: u64 = 60;

/// 记录各目标客户端上次自动热切换时间戳，避免因瞬时错误或网络波动引发震荡连续换号
static LAST_AUTO_SWITCH_BY_TARGET: Lazy<Mutex<HashMap<String, Instant>>> =
    Lazy::new(|| Mutex::new(HashMap::new()));
static AUTO_SWITCH_RUN_LOCK: Lazy<tokio::sync::Mutex<()>> =
    Lazy::new(|| tokio::sync::Mutex::new(()));

/// 规范化自动切换目标客户端列表，保底顺序 classic -> ide -> acp -> agy，空配置回退 ["classic"]
pub fn normalize_auto_switch_targets(raw: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    for item in raw {
        match item.trim().to_lowercase().as_str() {
            "classic" => {
                seen.insert("classic");
            }
            "ide" => {
                seen.insert("ide");
            }
            "acp" | "plugin" | "ide-plugin" => {
                seen.insert("acp");
            }
            "agy" | "cli" => {
                seen.insert("agy");
            }
            _ => {}
        }
    }
    if seen.is_empty() {
        return crate::models::config::default_classic_auto_switch_targets();
    }
    ["classic", "ide", "acp", "agy"]
        .into_iter()
        .filter(|t| seen.contains(t))
        .map(str::to_string)
        .collect()
}

fn target_display_name(target: &str) -> &'static str {
    match target {
        "classic" => "经典款",
        "ide" => "Antigravity IDE",
        "acp" => "IDE 插件 (ACP)",
        "agy" => "agy CLI",
        _ => "Antigravity",
    }
}

fn is_target_cooldown_active(target: &str) -> bool {
    let guard = LAST_AUTO_SWITCH_BY_TARGET
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard
        .get(target)
        .is_some_and(|t| t.elapsed().as_secs() < AUTO_SWITCH_COOLDOWN_SECS)
}

fn record_target_switch_now(target: &str) {
    let mut guard = LAST_AUTO_SWITCH_BY_TARGET
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    guard.insert(target.to_string(), Instant::now());
}

#[derive(Debug, Clone, PartialEq, Eq)]
enum WslAgyStatus {
    SafeIdle(crate::modules::wsl_sync::VerifiedWslSyncScope),
    ActiveInDistro(String),
    ProbeUnavailable(String),
}

#[derive(Clone)]
struct RuntimeEnv;

impl RuntimeEnv {
    #[inline]
    fn current() -> Self {
        Self
    }

    #[inline]
    fn load_app_config(&self) -> Result<crate::models::AppConfig, String> {
        config::load_app_config()
    }

    #[inline]
    fn is_antigravity_running(&self, client: Option<&str>) -> bool {
        process::is_antigravity_running(client)
    }

    #[inline]
    fn is_process_running_by_name(&self, name: &str) -> bool {
        process::is_process_running_by_name(name)
    }

    #[inline]
    fn probe_wsl_agy_status(&self, custom_home: Option<&str>) -> WslAgyStatus {
        probe_wsl_agy_status_live(custom_home)
    }

    #[inline]
    fn detect_active_clients_status(&self) -> Result<ActiveClientsStatus, String> {
        account::detect_active_clients_status()
    }

    #[inline]
    fn list_accounts(&self) -> Result<Vec<Account>, String> {
        account::list_accounts()
    }

    #[inline]
    async fn switch_account<F>(
        &self,
        account_id: &str,
        target: Option<&str>,
        integration: &crate::modules::integration::SystemManager,
        pre_write_check: F,
    ) -> Result<(), String>
    where
        F: FnOnce() -> Result<Option<crate::modules::wsl_sync::VerifiedWslSyncScope>, String>
            + Send,
    {
        account::switch_account_with_pre_write_check(
            account_id,
            target,
            integration,
            pre_write_check,
        )
        .await
    }
}

fn target_touches_shared_agy_keyring(target: &str) -> bool {
    // In `modules/integration.rs`, `classic` (v2.0+ / default Keyring path), `ide` (2.6.0+ Keyring
    // sync), and `agy` all write to the shared system credential store (`gemini` / `antigravity`
    // across macOS Keychain, Windows Credential Manager, and Linux Secret Service). Only `acp`
    // uses isolated `acp_token.json` (and macOS `antigravity-acp`).
    matches!(target, "classic" | "ide" | "agy")
}

fn target_conflicts_with_active_agy_for_os(
    target: &str,
    wsl_sync_enabled: bool,
    is_windows: bool,
) -> bool {
    // On Windows with `wsl_sync_enabled = true`, `account::switch_account(..., Some("acp"), ...)`
    // sees `handles_wsl_sync(Some("acp")) == false` and falls back to `wsl_sync::sync_account_to_wsl`,
    // which writes `.gemini/jetski-standalone-oauth-token`, `antigravity/antigravity-oauth-token`,
    // `oauth_creds.json`, `google_accounts.json`, injects WSL IDE `state.vscdb`, and reloads WSL
    // `language_server` / `agy` processes (intersecting #4240).
    target_touches_shared_agy_keyring(target) || (is_windows && wsl_sync_enabled && target == "acp")
}

fn target_conflicts_with_active_agy(target: &str, wsl_sync_enabled: bool) -> bool {
    target_conflicts_with_active_agy_for_os(target, wsl_sync_enabled, cfg!(target_os = "windows"))
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const WSL_AGY_PROC_PROBE_SCRIPT: &str = "for p in /proc/[0-9]*; do [ \"$p\" = \"/proc/$$\" ] && continue; c=$(cat \"$p/comm\" 2>/dev/null) || continue; [ \"$c\" = \"agy\" ] && exit 0; a0=$(tr '\\0' '\\n' < \"$p/cmdline\" 2>/dev/null | head -n 1); case \"$a0\" in agy|*/agy) exit 0 ;; esac; done; exit 1\n";

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn normalize_running_wsl_distros(running_distros: &[String]) -> Vec<String> {
    let mut seen = HashSet::new();
    let mut normalized = Vec::new();
    for distro in running_distros {
        let trimmed = distro.trim();
        if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("docker-desktop-data") {
            continue;
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            normalized.push(trimmed.to_string());
        }
    }
    normalized
}

#[derive(Debug, Clone, PartialEq, Eq)]
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
enum WslDistroProbeOutcome {
    SafeIdle,
    ActiveInDistro(String),
    ProbeUnavailable(String),
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn resolve_wsl_probe_plan_with<FExists>(
    running_distros: &[String],
    custom_home: Option<&str>,
    path_exists: FExists,
) -> (Vec<String>, crate::modules::wsl_sync::VerifiedWslSyncScope)
where
    FExists: Fn(&std::path::Path) -> bool,
{
    let normalized = normalize_running_wsl_distros(running_distros);
    let normalized_lower: HashSet<String> =
        normalized.iter().map(|d| d.to_ascii_lowercase()).collect();
    let target = crate::modules::wsl_sync::resolve_wsl_sync_target_with(
        custom_home,
        |distro| {
            normalized
                .iter()
                .any(|running| running.eq_ignore_ascii_case(distro))
        },
        path_exists,
    );

    match target {
        crate::modules::wsl_sync::WslSyncTarget::CustomWslHome { distro, path } => {
            if let Some(canonical) = normalized
                .iter()
                .find(|running| running.eq_ignore_ascii_case(&distro))
                .cloned()
            {
                let mut verified_distros_lower = HashSet::new();
                verified_distros_lower.insert(canonical.to_ascii_lowercase());
                return (
                    vec![canonical],
                    crate::modules::wsl_sync::VerifiedWslSyncScope::PinnedCustomHome {
                        path,
                        verified_distros_lower,
                    },
                );
            }
            (
                normalized,
                crate::modules::wsl_sync::VerifiedWslSyncScope::VerifiedDistrosOnly(
                    normalized_lower,
                ),
            )
        }
        crate::modules::wsl_sync::WslSyncTarget::CustomLocalPath(path) => (
            normalized,
            crate::modules::wsl_sync::VerifiedWslSyncScope::PinnedCustomHome {
                path,
                verified_distros_lower: normalized_lower,
            },
        ),
        crate::modules::wsl_sync::WslSyncTarget::AllRunningDistros => (
            normalized,
            crate::modules::wsl_sync::VerifiedWslSyncScope::VerifiedDistrosOnly(normalized_lower),
        ),
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn interpret_wsl_distro_probe_outcome(
    distro: &str,
    exit_code: Option<i32>,
) -> WslDistroProbeOutcome {
    match exit_code {
        Some(0) => WslDistroProbeOutcome::ActiveInDistro(distro.to_string()),
        Some(1) => WslDistroProbeOutcome::SafeIdle,
        Some(code) => WslDistroProbeOutcome::ProbeUnavailable(format!(
            "WSL process probe exited with status {} in distro '{}'",
            code, distro
        )),
        None => WslDistroProbeOutcome::ProbeUnavailable(format!(
            "WSL process probe timed out or terminated in distro '{}'",
            distro
        )),
    }
}

#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
fn probe_wsl_agy_status_with<FList, FExists, FProbe>(
    custom_home: Option<&str>,
    list_running_distros: FList,
    path_exists: FExists,
    mut probe_distro: FProbe,
) -> WslAgyStatus
where
    FList: FnOnce() -> Result<Vec<String>, String>,
    FExists: Fn(&std::path::Path) -> bool,
    FProbe: FnMut(&str) -> Result<Option<i32>, String>,
{
    let running = match list_running_distros() {
        Ok(distros) => distros,
        Err(e) => return WslAgyStatus::ProbeUnavailable(e),
    };

    let (targets, verified_scope) = resolve_wsl_probe_plan_with(&running, custom_home, path_exists);

    for distro in targets {
        let outcome = match probe_distro(&distro) {
            Ok(code) => interpret_wsl_distro_probe_outcome(&distro, code),
            Err(e) => {
                WslDistroProbeOutcome::ProbeUnavailable(format!("distro '{}': {}", distro, e))
            }
        };
        match outcome {
            WslDistroProbeOutcome::SafeIdle => {}
            WslDistroProbeOutcome::ActiveInDistro(active_distro) => {
                return WslAgyStatus::ActiveInDistro(active_distro);
            }
            WslDistroProbeOutcome::ProbeUnavailable(reason) => {
                return WslAgyStatus::ProbeUnavailable(reason);
            }
        }
    }

    WslAgyStatus::SafeIdle(verified_scope)
}

#[cfg(target_os = "windows")]
fn run_wsl_command_bounded(
    args: &[&str],
    stdin_bytes: Option<&[u8]>,
    timeout: std::time::Duration,
) -> Result<std::process::Output, String> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let mut cmd = std::process::Command::new("wsl.exe");
    cmd.args(args);
    cmd.creation_flags(CREATE_NO_WINDOW);
    crate::modules::wsl_sync::run_command_bounded(&mut cmd, stdin_bytes, timeout)
        .map_err(|e| format!("wsl.exe {}", e))
}

#[cfg(target_os = "windows")]
fn probe_wsl_agy_status_live(custom_home: Option<&str>) -> WslAgyStatus {
    probe_wsl_agy_status_with(
        custom_home,
        || {
            let list_out = run_wsl_command_bounded(
                &["--list", "--running", "--quiet"],
                None,
                std::time::Duration::from_secs(2),
            )?;
            if !list_out.status.success() {
                return Err(format!(
                    "wsl.exe --list --running exited with status {:?}",
                    list_out.status.code()
                ));
            }
            Ok(crate::modules::wsl_sync::extract_distro_names_from_output(
                &list_out.stdout,
            ))
        },
        |p| p.exists(),
        |distro| {
            let out = run_wsl_command_bounded(
                &["-d", distro, "--", "sh", "-s"],
                Some(WSL_AGY_PROC_PROBE_SCRIPT.as_bytes()),
                std::time::Duration::from_millis(1500),
            )?;
            Ok(out.status.code())
        },
    )
}

#[cfg(not(target_os = "windows"))]
fn probe_wsl_agy_status_live(_custom_home: Option<&str>) -> WslAgyStatus {
    WslAgyStatus::SafeIdle(
        crate::modules::wsl_sync::VerifiedWslSyncScope::VerifiedDistrosOnly(HashSet::new()),
    )
}

const PRE_WRITE_ABORT_PREFIX: &str = "__AUTO_SWITCH_PRE_WRITE_ABORT__:";

fn check_active_agy_block_reason(
    runtime: &RuntimeEnv,
    target: &str,
    wsl_sync_enabled: bool,
    wsl_custom_home: Option<&str>,
) -> Result<crate::modules::wsl_sync::VerifiedWslSyncScope, String> {
    if target_conflicts_with_active_agy(target, wsl_sync_enabled)
        && runtime.is_process_running_by_name("agy")
    {
        return Err("active host agy CLI session detected".to_string());
    }

    // Fail closed when WSL sync is enabled: Windows host `sysinfo` cannot reliably observe Linux
    // `agy` processes running inside WSL distros, yet switching writes WSL credentials / IDE DBs
    // and sends reload signals (`pkill`) to WSL processes.
    if wsl_sync_enabled {
        match runtime.probe_wsl_agy_status(wsl_custom_home) {
            WslAgyStatus::SafeIdle(verified_scope) => return Ok(verified_scope),
            WslAgyStatus::ActiveInDistro(distro) => {
                return Err(format!(
                    "active agy CLI session detected inside WSL distro '{}'",
                    distro
                ));
            }
            WslAgyStatus::ProbeUnavailable(reason) => {
                return Err(format!(
                    "WSL sync is enabled and WSL active-agy safety check is unavailable ({}); conservatively skipping auto-switch",
                    reason
                ));
            }
        }
    }

    Ok(crate::modules::wsl_sync::VerifiedWslSyncScope::Denied {
        reason: "WSL sync was disabled during auto-switch pre-flight".to_string(),
    })
}

fn active_account_id_for_target(
    target: &str,
    status: &ActiveClientsStatus,
    classic_running: bool,
    ide_running: bool,
) -> Option<String> {
    match target {
        "classic" if classic_running => status.classic_account_id.clone(),
        "ide" if ide_running => status.ide_account_id.clone(),
        "acp" => status.acp_account_id.clone(),
        "agy" => status.agy_account_id.clone(),
        _ => None,
    }
}

/// 为指定目标客户端挑选最佳候选账号；当目标与运行中的同钥匙串桌面端共享凭据时，优先对齐同钥匙串健康账号避免互相顶号
pub fn select_candidate_for_target(
    target: &str,
    current_id: &str,
    accounts: &[Account],
    threshold: i32,
    monitored_models: &[String],
    running_desktop_account_ids: &[&str],
) -> Option<Account> {
    if target_touches_shared_agy_keyring(target) {
        let now_ts = chrono::Utc::now().timestamp();
        for &desktop_id in running_desktop_account_ids {
            if desktop_id == current_id {
                continue;
            }
            if let Some(acc) = accounts.iter().find(|acc| {
                acc.id == desktop_id
                    && !acc.disabled
                    && !acc.banned
                    && !acc.is_validation_block_active(now_ts)
                    && !is_account_depleted(acc, threshold, monitored_models)
            }) {
                return Some(acc.clone());
            }
        }
    }
    find_best_candidate(current_id, accounts, threshold, monitored_models)
}

fn fraction_to_pct_floor(fraction: f64) -> i32 {
    ((fraction * 100.0) + 1e-6).floor().clamp(0.0, 100.0) as i32
}

fn collect_known_g4_codenames(quota: &QuotaData) -> Vec<String> {
    quota
        .models
        .iter()
        .filter_map(|m| {
            let nl = m.name.trim().to_lowercase();
            if nl.contains("-disabled") || nl.ends_with("_disabled") {
                None
            } else {
                crate::proxy::common::model_mapping::extract_gemini4_codename(&nl)
            }
        })
        .collect()
}

fn effective_group_percentage(
    group: &crate::models::quota::QuotaGroup,
    now_ts: i64,
    weekly_fuse_fraction: f64,
) -> Option<i32> {
    // 周配额熔断检查：未过期的周额度 <= weekly_fuse_fraction 视为枯竭
    let weekly_bucket = group.buckets.iter().find(|b| {
        let win = format!("{} {}", b.window, b.bucket_id).to_lowercase();
        (win.contains("week") || win.contains("7d")) && !b.is_expired(now_ts)
    });
    if let Some(b) = weekly_bucket {
        if b.remaining_fraction <= weekly_fuse_fraction {
            return Some(0);
        }
    }

    // 5H 滚动桶
    let five_hour_bucket = group.buckets.iter().find(|b| {
        let win = format!("{} {}", b.window, b.bucket_id).to_lowercase();
        (win.contains("5h") || win.contains("hour")) && !b.is_expired(now_ts)
    });

    let weekly_pct = weekly_bucket.map(|b| fraction_to_pct_floor(b.remaining_fraction));
    let five_hour_pct = five_hour_bucket.map(|b| fraction_to_pct_floor(b.remaining_fraction));

    match (weekly_pct, five_hour_pct) {
        (Some(w), Some(f)) => Some(w.min(f)),
        (Some(w), None) => Some(w),
        (None, Some(f)) => Some(f),
        (None, None) => None,
    }
}

fn find_general_gemini_group_in<'a>(
    groups: &'a [crate::models::quota::QuotaGroup],
    known_codenames: &[String],
) -> Option<&'a crate::models::quota::QuotaGroup> {
    groups
        .iter()
        .find(|g| {
            g.dedicated_g4_codename(known_codenames).is_none()
                && !g.is_third_party()
                && (g.display_name.to_lowercase().contains("gemini")
                    || g.buckets
                        .iter()
                        .any(|b| b.bucket_id.to_lowercase().contains("gemini")))
        })
        .or_else(|| {
            groups
                .iter()
                .find(|g| g.dedicated_g4_codename(known_codenames).is_none() && !g.is_third_party())
        })
}

/// 提取指定模型大类（Gemini 或 第三方模型/Claude）的有效可用配额百分比 (0-100)
pub fn get_category_percentage(quota: &QuotaData, category: &str) -> Option<i32> {
    let cat = category.to_lowercase();
    let is_claude = cat.contains("claude") || cat.contains("gpt") || cat.contains("third");
    let is_gemini = cat.contains("gemini") || (!is_claude && cat == "gemini");

    // 1. 优先从双窗口 quota_groups 提取，综合周配额与 5H 配额取较短板 min(weekly, 5h)
    if let Some(ref groups) = quota.quota_groups {
        let known_codenames = collect_known_g4_codenames(quota);
        let now_ts = chrono::Utc::now().timestamp();
        let target_group = if is_claude {
            groups
                .iter()
                .find(|g| g.dedicated_g4_codename(&known_codenames).is_none() && g.is_third_party())
        } else if is_gemini {
            find_general_gemini_group_in(groups, &known_codenames)
        } else {
            None
        };

        if let Some(group) = target_group {
            if let Some(pct) = effective_group_percentage(group, now_ts, 0.05) {
                return Some(pct);
            }
        }
    }

    // 2. 回退到单模型 models 列表（取同类别未禁用模型的最低可用配额，避免单模型虚高遮蔽短板）
    if is_gemini {
        if let Some(min_pct) = quota
            .models
            .iter()
            .filter(|m| {
                let nl = m.name.trim().to_lowercase();
                !nl.contains("-disabled") && !nl.ends_with("_disabled") && nl.contains("gemini")
            })
            .map(|m| m.percentage)
            .min()
        {
            return Some(min_pct);
        }
    } else if is_claude {
        if let Some(min_pct) = quota
            .models
            .iter()
            .filter(|m| {
                let nl = m.name.trim().to_lowercase();
                !nl.contains("-disabled")
                    && !nl.ends_with("_disabled")
                    && (nl.contains("claude") || nl.contains("gpt"))
            })
            .map(|m| m.percentage)
            .min()
        {
            return Some(min_pct);
        }
    }

    None
}

/// 查找指定模型在配额中的有效剩余百分比 (0-100)
pub fn find_model_percentage(quota: &QuotaData, model_pattern: &str) -> Option<i32> {
    let pat = model_pattern.to_lowercase();

    // 0. 若为大类分类（gemini 或 claude/third_party），直接按算力池大类聚合计算
    if pat == "gemini" || pat == "claude" || pat == "third_party" || pat == "third" {
        return get_category_percentage(quota, &pat);
    }

    // 1. 双窗口配额约束（周配额 + 5H 取短板；若周配额 <= 1% 直接熔断归零）。
    //    专用 G4 分组（如 Gemini 4 Argon）仅约束对应代号模型；非专用模式回退至所属通用分组，不混用无关专用组。
    let group_constraint = quota.quota_groups.as_ref().and_then(|groups| {
        let now_ts = chrono::Utc::now().timestamp();
        let is_gemini_pat = pat.contains("gemini");
        let is_claude_pat = pat.contains("claude") || pat.contains("gpt") || pat.contains("3p");
        let pat_codename = crate::proxy::common::model_mapping::extract_gemini4_codename(&pat);
        let known_codenames = collect_known_g4_codenames(quota);

        let matched_group = if let Some(ref code) = pat_codename {
            groups
                .iter()
                .find(|g| {
                    g.dedicated_g4_codename(&known_codenames).as_deref() == Some(code.as_str())
                })
                .or_else(|| find_general_gemini_group_in(groups, &known_codenames))
        } else if is_claude_pat {
            groups
                .iter()
                .find(|g| g.dedicated_g4_codename(&known_codenames).is_none() && g.is_third_party())
        } else if is_gemini_pat {
            find_general_gemini_group_in(groups, &known_codenames)
        } else {
            None
        };

        matched_group.and_then(|g| effective_group_percentage(g, now_ts, 0.01))
    });

    if group_constraint == Some(0) {
        return Some(0);
    }

    // 2. 查找模型列表中的百分比，并与所属算力池双窗口约束取最小值
    // 2.1 精确匹配
    let model_pct = if let Some(m) = quota.models.iter().find(|m| m.name.to_lowercase() == pat) {
        Some(m.percentage)
    // 2.2 子串包含匹配 (如 model_pattern = "gemini-3.8-flash" 匹配 "gemini-3.8-flash-high")
    } else if let Some(m) = quota
        .models
        .iter()
        .find(|m| m.name.to_lowercase().contains(&pat))
    {
        Some(m.percentage)
    // 2.3 反向包含匹配 (如 model.name = "gemini-3.8-flash" 包含在 "gemini-3.8-flash-tiered" 中)
    } else {
        quota
            .models
            .iter()
            .find(|m| pat.contains(&m.name.to_lowercase()))
            .map(|m| m.percentage)
    };

    if let Some(pct) = model_pct {
        return Some(match group_constraint {
            Some(g_pct) => pct.min(g_pct),
            None => pct,
        });
    }

    if quota.models.is_empty() {
        return group_constraint;
    }

    None
}

/// 判断账号是否已被判定为“配额耗尽/不可用”
///
/// * `threshold`: 触发阈值百分比 (0-99)。当监控模型配额 <= threshold 时判定为耗尽
/// * `monitored_models`: 监控模型列表。若非空，任一监控模型低于阈值即判定为耗尽；若为空，则全部核心模型归零才触发
pub fn is_account_depleted(account: &Account, threshold: i32, monitored_models: &[String]) -> bool {
    // 1. 禁用或封禁；验证锁只有权威探针成功或用户显式解除才能清除。
    if account.disabled
        || account.banned
        || account.is_validation_block_active(chrono::Utc::now().timestamp())
    {
        return true;
    }

    // 2. 无配额数据时不盲目判定为耗尽，避免未初始化时被误切
    let Some(ref q) = account.quota else {
        return false;
    };

    // 3. 403 访问被拒
    if q.is_forbidden {
        return true;
    }

    // 4. 模型级 403：只有所有监控模型都被冻结时才判定整号耗尽；
    //    未配置监控模型时不因单个模型冻结而整号判死。
    if !account.forbidden_models.is_empty()
        && !monitored_models.is_empty()
        && monitored_models
            .iter()
            .all(|model| account.is_model_forbidden(model))
    {
        return true;
    }

    // 5. 用户指定了监控模型：任一监控模型额度 <= threshold 即触发
    if !monitored_models.is_empty() {
        for model_id in monitored_models {
            if let Some(pct) = find_model_percentage(q, model_id) {
                if pct <= threshold {
                    return true;
                }
            }
        }
        return false;
    }

    // 6. 默认回退逻辑：未指定监控模型时，检查所有 Gemini 核心模型
    let gemini_models: Vec<_> = q
        .models
        .iter()
        .filter(|m| {
            let name = m.name.to_lowercase();
            name.contains("gemini")
        })
        .collect();

    if !gemini_models.is_empty() {
        let has_available_gemini = gemini_models.iter().any(|m| {
            find_model_percentage(q, &m.name).is_some_and(|percentage| percentage > threshold)
        });
        if !has_available_gemini {
            return true;
        }
    } else if !q.models.is_empty() {
        let has_any = q.models.iter().any(|m| {
            find_model_percentage(q, &m.name).is_some_and(|percentage| percentage > threshold)
        });
        if !has_any {
            return true;
        }
    } else if let Some(pct) = get_category_percentage(q, "gemini") {
        if pct <= threshold {
            return true;
        }
    }

    false
}

/// 计算候选账号的优选评分（分值越高越优先）
/// 权重层级：订阅等级 (50k-200k) > 有效剩余配额 (0-10000, 每 1% = +100) > LRU 空闲破局 (0-24)
pub fn calculate_candidate_score(account: &Account, monitored_models: &[String]) -> i64 {
    let mut score: i64 = 0;

    // 1. 订阅等级梯队 (Tier Priority)
    if let Some(ref q) = account.quota {
        let tier = if q
            .raw_tier
            .as_deref()
            .and_then(crate::models::quota::workspace_subscription_tier)
            .is_some()
        {
            Some("ENTERPRISE")
        } else {
            q.subscription_tier.as_deref()
        };
        if let Some(tier) = tier {
            match tier.to_uppercase().as_str() {
                "ULTRA" => score += 200_000,
                "PRO" | "ENTERPRISE" => score += 100_000,
                "PLUS" => score += 50_000,
                _ => {}
            }
        }
    }

    // 2. 监控模型配额加权评分（每 1% 权重 100，严格压过最多 24 小时的 LRU 破局分）
    if let Some(ref q) = account.quota {
        if !monitored_models.is_empty() {
            let mut monitored_sum = 0i64;
            let mut count = 0i64;
            for model_id in monitored_models {
                if let Some(pct) = find_model_percentage(q, model_id) {
                    monitored_sum += pct as i64;
                    count += 1;
                }
            }
            if count > 0 {
                score += (monitored_sum / count) * 100;
            } else {
                let max_pct = q
                    .models
                    .iter()
                    .map(|m| m.percentage)
                    .max()
                    .or_else(|| get_category_percentage(q, "gemini"))
                    .unwrap_or(0);
                score += (max_pct as i64) * 100;
            }
        } else {
            let max_pct = q
                .models
                .iter()
                .map(|m| m.percentage)
                .max()
                .or_else(|| get_category_percentage(q, "gemini"))
                .unwrap_or(0);
            score += (max_pct as i64) * 100;
        }
    }

    // 3. LRU 破局机制：同配额下优先选择最久未使用的账号（上限 24 分）
    let last_used = account.last_used;
    let now = chrono::Utc::now().timestamp();
    let idle_hours = ((now - last_used).max(0) / 3600).min(24);
    score += idle_hours;

    score
}

/// 从所有账号中挑选当前最适合经典款切换的候选账号
pub fn find_best_candidate(
    current_id: &str,
    accounts: &[Account],
    threshold: i32,
    monitored_models: &[String],
) -> Option<Account> {
    let now = chrono::Utc::now().timestamp();
    accounts
        .iter()
        .filter(|acc| {
            acc.id != current_id
                && !acc.disabled
                && !acc.banned
                && !acc.is_validation_block_active(now)
                && !is_account_depleted(acc, threshold, monitored_models)
        })
        .max_by_key(|acc| calculate_candidate_score(acc, monitored_models))
        .cloned()
}

/// 检查并执行已启用客户端（经典款 / IDE / ACP / agy CLI）的配额耗尽自动切号
pub async fn check_and_auto_switch_all(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<&tauri::AppHandle>,
) -> Result<Vec<(String, String)>, String> {
    let _run_guard = AUTO_SWITCH_RUN_LOCK.lock().await;
    let runtime = RuntimeEnv::current();

    // 1. 配置检查
    let Ok(cfg) = runtime.load_app_config() else {
        return Ok(Vec::new());
    };

    let wsl_sync_enabled = cfg.wsl_sync_enabled;
    let wsl_custom_home = cfg.wsl_custom_home.clone();
    let switch_config = if cfg.classic_auto_switch.enabled {
        cfg.classic_auto_switch
    } else if cfg.auto_switch_classic_depleted {
        // 兼容旧版单一布尔字段
        crate::models::config::ClassicAutoSwitchConfig {
            enabled: true,
            threshold_percentage: 0,
            monitored_models: vec![
                "gemini-3.8-flash".to_string(),
                "claude".to_string(),
                "gemini-3.1-pro-high".to_string(),
            ],
            targets: crate::models::config::default_classic_auto_switch_targets(),
        }
    } else {
        return Ok(Vec::new());
    };

    let threshold = switch_config.threshold_percentage as i32;
    let monitored_models = &switch_config.monitored_models;
    let targets = normalize_auto_switch_targets(&switch_config.targets);

    let classic_running = runtime.is_antigravity_running(None);
    let ide_running = runtime.is_antigravity_running(Some("ide"));
    let status = runtime.detect_active_clients_status()?;
    let accounts = runtime.list_accounts()?;

    let integration = match app_handle {
        Some(h) => crate::modules::integration::SystemManager::Desktop(h.clone()),
        None => crate::modules::integration::SystemManager::Headless,
    };

    let mut effective_classic_id = status.classic_account_id.clone();
    let mut effective_ide_id = status.ide_account_id.clone();
    let mut switched: Vec<(String, String)> = Vec::new();

    for target in targets {
        if is_target_cooldown_active(&target) {
            logger::log_info(&format!(
                "[AutoSwitch] Cooldown active for target '{}', skipping check.",
                target
            ));
            continue;
        }

        // 遵循 #3509 并保护共享系统钥匙串与 Windows WSL 同步路径：按目标逐次现查宿主机及 WSL 活跃 `agy` 状态，
        // 无法确认 WSL 安全时采取保守跳过（fail-closed）并输出可观测原因。
        if let Err(reason) = check_active_agy_block_reason(
            &runtime,
            &target,
            wsl_sync_enabled,
            wsl_custom_home.as_deref(),
        ) {
            logger::log_warn(&format!(
                "[AutoSwitch] Skipping '{}' auto-switch: {}.",
                target, reason
            ));
            continue;
        }

        let Some(current_id) =
            active_account_id_for_target(&target, &status, classic_running, ide_running)
        else {
            continue;
        };

        let current_acc = accounts.iter().find(|a| a.id == current_id);
        let is_depleted = match current_acc {
            Some(acc) => is_account_depleted(acc, threshold, monitored_models),
            None => true, // 当前绑定的账号在本地索引不存在，视为异常需切号
        };

        if !is_depleted {
            continue;
        }

        let current_email = current_acc
            .map(|a| a.email.clone())
            .unwrap_or_else(|| current_id.clone());
        logger::log_warn(&format!(
            "[AutoSwitch] Target '{}' account {} fell below threshold (<= {}%). Searching for replacement...",
            target, current_email, threshold
        ));

        let mut peer_running_desktop_ids = Vec::new();
        if target != "classic" && classic_running {
            if let Some(ref id) = effective_classic_id {
                peer_running_desktop_ids.push(id.as_str());
            }
        }
        if target != "ide" && ide_running {
            if let Some(ref id) = effective_ide_id {
                peer_running_desktop_ids.push(id.as_str());
            }
        }

        let Some(candidate) = select_candidate_for_target(
            &target,
            &current_id,
            &accounts,
            threshold,
            monitored_models,
            &peer_running_desktop_ids,
        ) else {
            logger::log_warn(&format!(
                "[AutoSwitch] All available accounts in pool are depleted for target '{}'! Circuit breaker engaged.",
                target
            ));
            continue;
        };

        // Run final active-`agy`/WSL safety gate inside `switch_account_with_pre_write_check` after
        // async account preparation (token refresh / project resolution / fingerprint setup) completes
        // and strictly before any client credential, index pointer, or WSL write occurs.
        // Auto-switch always passes `Some(VerifiedWslSyncScope)` (using `Denied` when `wsl_sync_enabled`
        // was `false`) so `wsl_sync` never falls back to manual unrestricted sync if config flips.
        let pre_write_check = {
            let runtime = runtime.clone();
            let target = target.clone();
            let wsl_custom_home = wsl_custom_home.clone();
            move || match check_active_agy_block_reason(
                &runtime,
                &target,
                wsl_sync_enabled,
                wsl_custom_home.as_deref(),
            ) {
                Ok(scope) => Ok(Some(scope)),
                Err(reason) => Err(format!("{}{}", PRE_WRITE_ABORT_PREFIX, reason)),
            }
        };

        logger::log_info(&format!(
            "[AutoSwitch] Auto-switching target '{}' from {} to candidate {} (ID: {})",
            target, current_email, candidate.email, candidate.id
        ));

        let switch_result = runtime
            .switch_account(
                &candidate.id,
                Some(target.as_str()),
                &integration,
                pre_write_check,
            )
            .await;

        match switch_result {
            Ok(()) => {
                record_target_switch_now(&target);
                if target == "classic" {
                    effective_classic_id = Some(candidate.id.clone());
                } else if target == "ide" {
                    effective_ide_id = Some(candidate.id.clone());
                }

                if app_handle.is_some() {
                    let display = target_display_name(&target);
                    let msg = format!(
                        "{}当前账号配额低于预设阈值 ({}%)，已自动为您切换至 {}",
                        display, threshold, candidate.email
                    );
                    integration
                        .show_notification(&format!("Antigravity {}自动切换", display), &msg);
                }

                switched.push((target, candidate.email));
            }
            Err(e) => {
                if let Some(reason) = e.strip_prefix(PRE_WRITE_ABORT_PREFIX) {
                    logger::log_warn(&format!(
                        "[AutoSwitch] Aborting '{}' switch before credential write: {}.",
                        target, reason
                    ));
                } else {
                    logger::log_error(&format!(
                        "[AutoSwitch] Failed to switch target '{}' from {} to {}: {}",
                        target, current_email, candidate.email, e
                    ));
                }
            }
        }
    }

    if !switched.is_empty() {
        // 同步反代（如果已启动，同时涵盖 instance 与 admin_server）
        for tm in proxy_state.active_token_managers().await {
            let _ = tm.reload_all_accounts().await;
        }

        if let Some(handle) = app_handle {
            use tauri::Emitter;
            let _ = handle.emit("accounts://switched", ());
            let _ = crate::modules::tray::update_tray_menus(handle);
        }
    }

    Ok(switched)
}

/// 检查并执行经典款（及兼容调用方）配额耗尽自动热切换
pub async fn check_and_auto_switch_classic(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<&tauri::AppHandle>,
) -> Result<Option<String>, String> {
    let switched = check_and_auto_switch_all(proxy_state, app_handle).await?;
    Ok(switched
        .iter()
        .find(|(t, _)| t == "classic")
        .or_else(|| switched.first())
        .map(|(_, email)| email.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::quota::{ModelQuota, QuotaBucket, QuotaData, QuotaGroup};
    use crate::models::{Account, TokenData};

    fn make_test_account(
        id: &str,
        email: &str,
        flash_pct: i32,
        claude_pct: i32,
        tier: Option<&str>,
    ) -> Account {
        let mut q = QuotaData::new();
        q.subscription_tier = tier.map(String::from);
        q.models.push(ModelQuota {
            name: "gemini-3.8-flash".to_string(),
            percentage: flash_pct,
            reset_time: "".to_string(),
            display_name: None,
            supports_images: None,
            supports_thinking: None,
            thinking_budget: None,
            recommended: None,
            max_tokens: None,
            max_output_tokens: None,
            model: None,
            supported_mime_types: None,
        });
        q.models.push(ModelQuota {
            name: "claude-sonnet-4-6".to_string(),
            percentage: claude_pct,
            reset_time: "".to_string(),
            display_name: None,
            supports_images: None,
            supports_thinking: None,
            thinking_budget: None,
            recommended: None,
            max_tokens: None,
            max_output_tokens: None,
            model: None,
            supported_mime_types: None,
        });

        let mut acc = Account::new(
            id.to_string(),
            email.to_string(),
            TokenData::new(
                "test_access".to_string(),
                "test_refresh".to_string(),
                3600,
                Some(email.to_string()),
                None,
                None,
                false,
                None,
            ),
        );
        acc.quota = Some(q);
        acc.last_used = 1000;
        acc
    }

    #[test]
    fn test_is_account_depleted_with_custom_threshold() {
        let acc = make_test_account("acc1", "a1@test.com", 15, 80, None);
        let monitored = vec!["gemini-3.8-flash".to_string()];

        // 阈值 20%: 15% <= 20% -> 判定为耗尽
        assert!(is_account_depleted(&acc, 20, &monitored));

        // 阈值 10%: 15% > 10% -> 未耗尽
        assert!(!is_account_depleted(&acc, 10, &monitored));
    }

    #[test]
    fn test_is_account_depleted_specific_model_trigger() {
        let acc = make_test_account("acc1", "a1@test.com", 90, 5, None);

        // 如果用户只监控 claude，5% <= 10% -> 触发耗尽
        let monitored_claude = vec!["claude".to_string()];
        assert!(is_account_depleted(&acc, 10, &monitored_claude));

        // 如果用户只监控 flash，90% > 10% -> 不触发
        let monitored_flash = vec!["gemini-3.8-flash".to_string()];
        assert!(!is_account_depleted(&acc, 10, &monitored_flash));
    }

    #[test]
    fn test_is_account_depleted_model_forbidden_only_when_all_monitored_models_frozen() {
        let mut acc = make_test_account("acc1", "a1@test.com", 90, 90, None);
        acc.forbidden_models.insert("gemini-3.8-flash".to_string());

        // 只监控被冻结的 Gemini 模型 -> 耗尽
        assert!(is_account_depleted(
            &acc,
            10,
            &["gemini-3.8-flash".to_string()]
        ));
        // 监控未被冻结的 Claude -> 不判死
        assert!(!is_account_depleted(&acc, 10, &["claude".to_string()]));
        // 同时监控两者：并非全部冻结 -> 不整号判死
        assert!(!is_account_depleted(
            &acc,
            10,
            &["gemini-3.8-flash".to_string(), "claude".to_string()]
        ));
    }

    #[test]
    fn test_find_best_candidate_satisfies_threshold() {
        let current = make_test_account("current", "cur@test.com", 5, 5, None);
        // candidate 1 has low claude (8%), so with threshold 10% it's depleted for claude
        let cand1 = make_test_account("cand1", "c1@test.com", 80, 8, Some("PRO"));
        // candidate 2 has both high (60%, 70%)
        let cand2 = make_test_account("cand2", "c2@test.com", 60, 70, Some("FREE"));

        let monitored = vec!["claude".to_string()];
        let accounts = vec![current, cand1, cand2.clone()];

        let best = find_best_candidate("current", &accounts, 10, &monitored);
        assert!(best.is_some());
        assert_eq!(best.unwrap().id, "cand2");
    }

    #[test]
    fn test_calculate_candidate_score_tier_hierarchy() {
        let monitored = vec!["claude".to_string()];
        let ultra = make_test_account("u", "u@test.com", 50, 50, Some("ULTRA"));
        let pro = make_test_account("p", "p@test.com", 50, 50, Some("PRO"));
        let enterprise = make_test_account("e", "e@test.com", 50, 50, Some("ENTERPRISE"));
        let plus = make_test_account("pl", "pl@test.com", 50, 50, Some("PLUS"));
        let free = make_test_account("f", "f@test.com", 50, 50, Some("FREE"));

        let s_ultra = calculate_candidate_score(&ultra, &monitored);
        let s_pro = calculate_candidate_score(&pro, &monitored);
        let s_ent = calculate_candidate_score(&enterprise, &monitored);
        let s_plus = calculate_candidate_score(&plus, &monitored);
        let s_free = calculate_candidate_score(&free, &monitored);

        assert!(s_ultra > s_pro);
        assert_eq!(s_pro, s_ent);
        assert!(s_pro > s_plus);
        assert!(s_plus > s_free);
    }

    #[test]
    fn test_is_account_depleted_category_gemini_and_claude() {
        let acc = make_test_account("acc1", "a1@test.com", 8, 90, None);

        // 监控 gemini (此时 flash 为 8%)，阈值 10% -> 触发耗尽
        assert!(is_account_depleted(&acc, 10, &["gemini".to_string()]));

        // 监控 claude (此时 claude 为 90%)，阈值 10% -> 未耗尽
        assert!(!is_account_depleted(&acc, 10, &["claude".to_string()]));

        // 两者都监控，任一低于阈值即触发 -> 触发耗尽
        assert!(is_account_depleted(
            &acc,
            10,
            &["gemini".to_string(), "claude".to_string()]
        ));
    }

    #[test]
    fn test_is_account_depleted_with_empty_models_quota_groups_fallback() {
        // 当 q.models 为空时，通过 q.quota_groups 回退判定
        let mut q = QuotaData::new();
        q.quota_groups = Some(vec![QuotaGroup {
            display_name: "Gemini Models".to_string(),
            description: None,
            buckets: vec![
                QuotaBucket {
                    bucket_id: "gemini-5h".to_string(),
                    window: "5h".to_string(),
                    remaining_fraction: 0.05, // 5% <= 10% 耗尽阈值
                    reset_time: "".to_string(),
                    observed_at: None,
                    cycle_tokens: None,
                    display_name: None,
                    description: None,
                },
                QuotaBucket {
                    bucket_id: "gemini-weekly".to_string(),
                    window: "weekly".to_string(),
                    remaining_fraction: 0.80,
                    reset_time: "".to_string(),
                    observed_at: None,
                    cycle_tokens: None,
                    display_name: None,
                    description: None,
                },
            ],
        }]);

        let mut acc = Account::new(
            "acc_empty_models".to_string(),
            "empty@test.com".to_string(),
            TokenData::new(
                "test_access".to_string(),
                "test_refresh".to_string(),
                3600,
                Some("empty@test.com".to_string()),
                None,
                None,
                false,
                None,
            ),
        );
        acc.quota = Some(q);

        // 默认监控空列表时使用 gemini 类别，5% <= 10% -> 耗尽
        assert!(is_account_depleted(&acc, 10, &[]));

        // 监控 gemini，5% <= 10% -> 耗尽
        assert!(is_account_depleted(&acc, 10, &["gemini".to_string()]));

        // 阈值降至 3% 时，5% > 3% -> 未耗尽
        assert!(!is_account_depleted(&acc, 3, &["gemini".to_string()]));
    }

    #[test]
    fn test_find_model_percentage_isolates_dedicated_g4_argon_and_matches_3p_bucket_id() {
        let now = chrono::Utc::now().timestamp();
        let future_reset = chrono::DateTime::from_timestamp(now + 7200, 0)
            .unwrap()
            .to_rfc3339();
        let mut q = QuotaData::new();
        q.models = vec![
            crate::models::quota::ModelQuota {
                name: "gemini-4-neon".to_string(),
                percentage: 85,
                reset_time: future_reset.clone(),
                display_name: None,
                supports_images: None,
                supports_thinking: None,
                thinking_budget: None,
                recommended: None,
                max_tokens: None,
                max_output_tokens: None,
                model: None,
                supported_mime_types: None,
            },
            crate::models::quota::ModelQuota {
                name: "claude-opus-5-5-high".to_string(),
                percentage: 70,
                reset_time: future_reset.clone(),
                display_name: None,
                supports_images: None,
                supports_thinking: None,
                thinking_budget: None,
                recommended: None,
                max_tokens: None,
                max_output_tokens: None,
                model: None,
                supported_mime_types: None,
            },
        ];
        q.quota_groups = Some(vec![
            QuotaGroup {
                display_name: "Gemini Models".to_string(),
                description: None,
                buckets: vec![QuotaBucket {
                    bucket_id: "gemini-weekly".to_string(),
                    window: "weekly".to_string(),
                    remaining_fraction: 0.85,
                    reset_time: future_reset.clone(),
                    observed_at: None,
                    cycle_tokens: None,
                    display_name: None,
                    description: None,
                }],
            },
            QuotaGroup {
                display_name: "Gemini 4 Argon".to_string(),
                description: None,
                buckets: vec![QuotaBucket {
                    bucket_id: "gemini-argon-wtu-weekly".to_string(),
                    window: "weekly".to_string(),
                    remaining_fraction: 0.0,
                    reset_time: future_reset.clone(),
                    observed_at: None,
                    cycle_tokens: None,
                    display_name: None,
                    description: None,
                }],
            },
            QuotaGroup {
                display_name: "Third Party Pool".to_string(),
                description: None,
                buckets: vec![QuotaBucket {
                    bucket_id: "3p-weekly".to_string(),
                    window: "weekly".to_string(),
                    remaining_fraction: 0.0,
                    reset_time: future_reset,
                    observed_at: None,
                    cycle_tokens: None,
                    display_name: None,
                    description: None,
                }],
            },
        ]);

        // Zeroed Argon group must NOT zero out gemini-4-neon
        assert_eq!(find_model_percentage(&q, "gemini-4-neon"), Some(85));
        // Exhausted 3p-weekly bucket (matched via bucket_id even without "claude" in display_name) MUST zero out claude
        assert_eq!(find_model_percentage(&q, "claude-opus-5-5-high"), Some(0));
    }
}
