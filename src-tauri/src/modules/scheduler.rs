use crate::models::Account;
use crate::modules::{account, config, logger, quota};
use chrono::Utc;
use once_cell::sync::Lazy;
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Mutex;
use tokio::time::{self, Duration};

// Warmup history: key = "email:bucket_or_model:weekly:cycle_id", value = warmup timestamp
static WARMUP_HISTORY: Lazy<Mutex<HashMap<String, i64>>> =
    Lazy::new(|| Mutex::new(load_warmup_history()));
static WARMUP_IN_FLIGHT: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));

const WEEKLY_WARMUP_SUCCESS_COOLDOWN_SECONDS: i64 = 6 * 86400;
const WEEKLY_WARMUP_FAILURE_COOLDOWN_SECONDS: i64 = 60 * 60;
const WEEKLY_WINDOW_SECONDS: i64 = 7 * 86400;
// Positive delta (reset_time ahead of local observation) can only be clock skew, so it gets a
// wider window. Negative delta can also mean a timer was just started by another client, so keep
// it tighter while still absorbing normal NTP skew.
const FLOATING_WEEKLY_BEFORE_TOLERANCE_SECS: i64 = 120;
const FLOATING_WEEKLY_AFTER_TOLERANCE_SECS: i64 = 300;

struct WarmupInFlightGuard {
    account_id: String,
}

impl Drop for WarmupInFlightGuard {
    fn drop(&mut self) {
        WARMUP_IN_FLIGHT
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&self.account_id);
    }
}

fn try_acquire_warmup_in_flight(account_id: &str) -> Option<WarmupInFlightGuard> {
    let mut in_flight = WARMUP_IN_FLIGHT.lock().unwrap_or_else(|e| e.into_inner());
    if in_flight.insert(account_id.to_string()) {
        Some(WarmupInFlightGuard {
            account_id: account_id.to_string(),
        })
    } else {
        None
    }
}

fn get_warmup_history_path() -> Result<PathBuf, String> {
    let data_dir = account::get_data_dir()?;
    Ok(data_dir.join("warmup_history.json"))
}

fn load_warmup_history() -> HashMap<String, i64> {
    match get_warmup_history_path() {
        Ok(path) if path.exists() => match std::fs::read_to_string(&path) {
            Ok(content) => serde_json::from_str(&content).unwrap_or_default(),
            Err(_) => HashMap::new(),
        },
        _ => HashMap::new(),
    }
}

fn save_warmup_history(history: &HashMap<String, i64>) {
    if let Ok(path) = get_warmup_history_path() {
        if let Ok(content) = serde_json::to_string_pretty(history) {
            if let Err(e) = crate::utils::fs::write_atomic(&path, content.as_bytes()) {
                logger::log_warn(&format!(
                    "[Scheduler] Failed to persist warmup history atomically: {}",
                    e
                ));
            }
        }
    }
}

pub fn record_warmup_history(key: &str, timestamp: i64) {
    record_warmup_history_in(&WARMUP_HISTORY, key, timestamp, save_warmup_history);
}

fn record_warmup_history_in(
    history: &Mutex<HashMap<String, i64>>,
    key: &str,
    timestamp: i64,
    persist: impl FnOnce(&HashMap<String, i64>),
) {
    let mut history = history.lock().unwrap_or_else(|e| e.into_inner());
    history.insert(key.to_string(), timestamp);
    persist(&history);
}

pub fn check_cooldown(key: &str, cooldown_seconds: i64) -> bool {
    let history = WARMUP_HISTORY.lock().unwrap_or_else(|e| e.into_inner());
    if let Some(&last_ts) = history.get(key) {
        let now = chrono::Utc::now().timestamp();
        now - last_ts < cooldown_seconds
    } else {
        false
    }
}

fn warmup_failure_history_key(key: &str) -> String {
    format!("{key}:failure")
}

fn is_weekly_bucket(window: &str, bucket_id: &str) -> bool {
    let win_lower = window.to_lowercase();
    let bid_lower = bucket_id.to_lowercase();
    win_lower.contains("week")
        || bid_lower.contains("week")
        || win_lower.contains("7d")
        || bid_lower.contains("7d")
}

fn is_warmup_cooldown_active(history: &HashMap<String, i64>, key: &str, now_ts: i64) -> bool {
    history
        .get(key)
        .is_some_and(|last_ts| now_ts - last_ts < WEEKLY_WARMUP_SUCCESS_COOLDOWN_SECONDS)
        || history
            .get(&warmup_failure_history_key(key))
            .is_some_and(|last_ts| now_ts - last_ts < WEEKLY_WARMUP_FAILURE_COOLDOWN_SECONDS)
}

/// Checks whether `(email, bucket_or_model)` already succeeded for any weekly cycle within the
/// 6-day success cooldown window (prevents double-firing when a bucket transitions across
/// `reset_ts` -> `""` -> floating `now + 7d` within the same week).
fn has_recent_weekly_bucket_success(
    history: &HashMap<String, i64>,
    email: &str,
    bucket_or_model: &str,
    now_ts: i64,
) -> bool {
    let prefix = format!("{email}:{bucket_or_model}:weekly:");
    history.iter().any(|(k, &last_ts)| {
        k.starts_with(&prefix)
            && !k.ends_with(":failure")
            && now_ts - last_ts < WEEKLY_WARMUP_SUCCESS_COOLDOWN_SECONDS
    })
}

fn is_weekly_cycle_cooldown_active(
    history: &HashMap<String, i64>,
    email: &str,
    bucket_or_model: &str,
    key: &str,
    cycle_id: &str,
    now_ts: i64,
) -> bool {
    is_warmup_cooldown_active(history, key, now_ts)
        || (cycle_id == "initial"
            && has_recent_weekly_bucket_success(history, email, bucket_or_model, now_ts))
}

fn snapshot_warmup_history() -> HashMap<String, i64> {
    WARMUP_HISTORY
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .clone()
}

fn record_warmup_failure(key: &str, timestamp: i64) {
    record_warmup_history(&warmup_failure_history_key(key), timestamp);
}

/// Helper to parse ISO8601 / RFC3339 or common slash/dash quota reset timestamps to UTC seconds
fn parse_reset_time_ts(s: &str) -> Option<i64> {
    crate::models::quota::parse_reset_timestamp(s)
}

/// Determine the weekly warmup cycle identifier for a full (`remaining_fraction >= 0.999`) bucket.
///
/// - Empty `reset_time`: returns `Some("initial")` to activate an uninitialized weekly timer.
/// - Valid timestamp with `now_ts >= reset_ts - 60`: returns `Some(reset_ts.to_string())`.
/// - Valid floating unstarted 7-day timestamp (`reset_ts ≈ observed_ts + 7d` within tolerance):
///   returns `Some("initial")` so accounts where upstream reports a rolling `now + 7d` timer
///   instead of an empty string can still be warmed up once per weekly cycle.
/// - Future non-floating or unparseable non-empty `reset_time`: returns `None` so an unparsed
///   format or already-running weekly timer never triggers a premature warmup.
fn weekly_warmup_cycle_id_with_observation(
    reset_time: &str,
    now_ts: i64,
    observed_ts: Option<i64>,
) -> Option<String> {
    if reset_time.trim().is_empty() {
        return Some("initial".to_string());
    }
    let reset_ts = parse_reset_time_ts(reset_time)?;
    if now_ts >= reset_ts - 60 {
        return Some(reset_ts.to_string());
    }
    if let Some(obs_ts) = observed_ts.filter(|&ts| ts > 0) {
        let delta = reset_ts - obs_ts;
        if (WEEKLY_WINDOW_SECONDS - FLOATING_WEEKLY_BEFORE_TOLERANCE_SECS
            ..=WEEKLY_WINDOW_SECONDS + FLOATING_WEEKLY_AFTER_TOLERANCE_SECS)
            .contains(&delta)
        {
            return Some("initial".to_string());
        }
    }
    None
}

fn weekly_warmup_history_key(email: &str, bucket_or_model: &str, cycle_id: &str) -> String {
    format!("{}:{}:weekly:{}", email, bucket_or_model, cycle_id)
}

/// Scheduler-compatible weekly history keys for the full weekly buckets of one quota group.
pub(crate) fn weekly_warmup_history_keys_for_group(
    email: &str,
    quota_data: &crate::models::QuotaData,
    group: &crate::models::quota::QuotaGroup,
    now_ts: i64,
) -> Vec<String> {
    let mut keys = Vec::new();
    for bucket in &group.buckets {
        if !is_weekly_bucket(&bucket.window, &bucket.bucket_id) || bucket.remaining_fraction < 0.999
        {
            continue;
        }
        let observed_ts = bucket
            .observed_at
            .map(|ms| ms / 1000)
            .or(Some(quota_data.last_updated));
        if let Some(cycle_id) =
            weekly_warmup_cycle_id_with_observation(&bucket.reset_time, now_ts, observed_ts)
        {
            let key = weekly_warmup_history_key(email, &bucket.bucket_id, &cycle_id);
            if !keys.contains(&key) {
                keys.push(key);
            }
        }
    }
    keys
}

/// Scheduler-compatible weekly history key for a full model when quota groups are unavailable.
pub(crate) fn weekly_warmup_history_keys_for_model(
    email: &str,
    quota_data: &crate::models::QuotaData,
    model_name: &str,
    now_ts: i64,
) -> Vec<String> {
    let Some(model) = quota_data
        .models
        .iter()
        .find(|model| model.name.eq_ignore_ascii_case(model_name))
    else {
        return Vec::new();
    };
    if model.percentage < 100 {
        return Vec::new();
    }
    weekly_warmup_cycle_id_with_observation(
        &model.reset_time,
        now_ts,
        Some(quota_data.last_updated),
    )
    .map(|cycle_id| vec![weekly_warmup_history_key(email, &model.name, &cycle_id)])
    .unwrap_or_default()
}

fn g4_warmup_variant_rank(name_lower: &str) -> u8 {
    if name_lower.ends_with("-low") || name_lower.contains("-low-") {
        0
    } else if name_lower.ends_with("-medium") || name_lower.contains("-medium-") {
        1
    } else if name_lower.ends_with("-high") || name_lower.contains("-high-") {
        3
    } else if name_lower.ends_with("-xhigh") || name_lower.contains("-xhigh-") {
        4
    } else {
        2
    }
}

/// Select a real, policy-allowed upstream model from `pool_models` to ping for a given group,
/// honoring any valid model in `monitored_models` that actually exists on the account.
///
/// - Never returns logical group placeholders (such as `"claude"` or `"gemini"`), retired IDs
///   absent from `pool_models`, or models blocked by `hide_unlisted_official_models` /
///   `blocked_models` (Ref #4358).
/// - Dedicated Gemini 4+ groups (e.g. Argon / Neon / Carbon) only select models matching that
///   codename instead of falling back to general Gemini Flash/Pro models.
fn pick_model_for_group_with_policy(
    group_name: &str,
    bucket_id: &str,
    monitored_models: &[String],
    pool_models: &[String],
    hide_unlisted_official_models: bool,
    blocked_models: &[String],
) -> String {
    let active_pool: Vec<&str> = pool_models
        .iter()
        .map(|s| s.trim())
        .filter(|m| {
            quota::is_warmup_model_policy_allowed(m, hide_unlisted_official_models, blocked_models)
        })
        .collect();

    let find_in_pool = |candidate: &str| -> Option<String> {
        let trimmed = candidate.trim();
        active_pool
            .iter()
            .find(|m| m.eq_ignore_ascii_case(trimmed))
            .map(|m| (*m).to_string())
    };

    let mut known_codenames: Vec<String> = Vec::new();
    for m in &active_pool {
        if let Some(code) =
            crate::proxy::common::model_mapping::extract_gemini4_codename(&m.to_lowercase())
        {
            if !known_codenames.iter().any(|c| c == &code) {
                known_codenames.push(code);
            }
        }
    }

    let dedicated_g4_code =
        crate::proxy::common::model_mapping::extract_group_g4_codename_with_known(
            &group_name.to_lowercase(),
            &bucket_id.to_lowercase(),
            &known_codenames,
        );

    if let Some(code) = dedicated_g4_code {
        for m in monitored_models {
            if crate::proxy::common::model_mapping::extract_gemini4_codename(&m.to_lowercase())
                .as_deref()
                == Some(code.as_str())
            {
                if let Some(actual) = find_in_pool(m) {
                    return actual;
                }
            }
        }
        return active_pool
            .iter()
            .filter(|m| {
                crate::proxy::common::model_mapping::extract_gemini4_codename(&m.to_lowercase())
                    .as_deref()
                    == Some(code.as_str())
            })
            .min_by_key(|m| g4_warmup_variant_rank(&m.to_lowercase()))
            .map(|m| (*m).to_string())
            .unwrap_or_default();
    }

    let is_3p = bucket_id.to_lowercase().contains("3p")
        || group_name.to_lowercase().contains("claude")
        || group_name.to_lowercase().contains("gpt");

    if is_3p {
        for m in monitored_models {
            let l = m.to_lowercase();
            if l.contains("claude") || l.contains("gpt") {
                if let Some(actual) = find_in_pool(m) {
                    return actual;
                }
            }
        }
        // 3P 兜底：从当前账号真实拥有的激活模型中挑选，绝不发送裸 "claude" 分组占位名
        active_pool
            .iter()
            .find(|m| {
                let l = m.to_lowercase();
                l.contains("claude") || l.contains("gpt")
            })
            .map(|m| (*m).to_string())
            .unwrap_or_default()
    } else {
        for m in monitored_models {
            if m.to_lowercase().contains("gemini") {
                if let Some(actual) = find_in_pool(m) {
                    return actual;
                }
            }
        }
        // Gemini 兜底：取号池最新 flash-low / 无后缀衍生 flash；若无则回退号池首个激活 Gemini 模型
        let pool_set: std::collections::HashSet<String> =
            active_pool.iter().map(|m| (*m).to_string()).collect();
        crate::proxy::common::model_gate::pick_background_model(&pool_set).unwrap_or_else(|| {
            active_pool
                .iter()
                .find(|m| m.to_lowercase().starts_with("gemini-"))
                .map(|m| (*m).to_string())
                .unwrap_or_default()
        })
    }
}

/// Pure candidate planner shared by both periodic scheduler and post-refresh warmup trigger.
/// Returns `Vec<(model_to_ping, history_key)>`.
fn collect_weekly_warmup_candidates(
    email: &str,
    quota_data: &crate::models::QuotaData,
    app_config: &crate::models::AppConfig,
    history: &HashMap<String, i64>,
    now_ts: i64,
) -> Vec<(String, String)> {
    if quota_data.is_forbidden {
        return Vec::new();
    }

    let hide_unlisted = app_config.proxy.hide_unlisted_official_models;
    let blocked_models = &app_config.proxy.blocked_models;
    let monitored_models = &app_config.scheduled_warmup.monitored_models;
    let mut candidates = Vec::new();

    let groups = quota_data
        .quota_groups
        .as_deref()
        .filter(|groups| !groups.is_empty());

    if let Some(groups) = groups {
        let pool_models: Vec<String> = quota_data.models.iter().map(|m| m.name.clone()).collect();
        for group in groups {
            for bucket in &group.buckets {
                if !is_weekly_bucket(&bucket.window, &bucket.bucket_id) {
                    continue;
                }
                if bucket.remaining_fraction < 0.999 {
                    continue;
                }
                let observed_ts = bucket
                    .observed_at
                    .map(|ms| ms / 1000)
                    .or(Some(quota_data.last_updated));
                let Some(cycle_id) = weekly_warmup_cycle_id_with_observation(
                    &bucket.reset_time,
                    now_ts,
                    observed_ts,
                ) else {
                    continue;
                };
                let history_key = weekly_warmup_history_key(email, &bucket.bucket_id, &cycle_id);
                if is_weekly_cycle_cooldown_active(
                    history,
                    email,
                    &bucket.bucket_id,
                    &history_key,
                    &cycle_id,
                    now_ts,
                ) {
                    continue;
                }
                let model_to_ping = pick_model_for_group_with_policy(
                    &group.display_name,
                    &bucket.bucket_id,
                    monitored_models,
                    &pool_models,
                    hide_unlisted,
                    blocked_models,
                );
                if model_to_ping.is_empty() {
                    continue;
                }
                candidates.push((model_to_ping, history_key));
            }
        }
    } else {
        // Fallback to models if quota_groups is not populated:
        // only warm up a single representative, policy-allowed model per account.
        let observed_ts = Some(quota_data.last_updated);
        for model in &quota_data.models {
            if model.percentage < 100 {
                continue;
            }
            if !monitored_models.contains(&model.name) {
                continue;
            }
            if !quota::is_warmup_model_policy_allowed(&model.name, hide_unlisted, blocked_models) {
                continue;
            }
            let Some(cycle_id) =
                weekly_warmup_cycle_id_with_observation(&model.reset_time, now_ts, observed_ts)
            else {
                continue;
            };
            let history_key = weekly_warmup_history_key(email, &model.name, &cycle_id);
            if !is_weekly_cycle_cooldown_active(
                history,
                email,
                &model.name,
                &history_key,
                &cycle_id,
                now_ts,
            ) {
                candidates.push((model.name.clone(), history_key));
                break;
            }
        }
    }

    candidates
}

/// Cached-first screening so the 5-minute scheduler only hits Google live when an account
/// actually has a weekly bucket at/past its reset deadline or an uninitialized/floating timer
/// that is outside cooldown. Avoids unconditional 5-minute full-pool quota polling.
fn account_needs_live_weekly_check(
    acc: &Account,
    app_config: &crate::models::AppConfig,
    history: &HashMap<String, i64>,
    now_ts: i64,
) -> bool {
    let Some(cached_quota) = acc.quota.as_ref() else {
        return true;
    };
    if cached_quota.is_forbidden {
        return false;
    }

    let hide_unlisted = app_config.proxy.hide_unlisted_official_models;
    let blocked_models = &app_config.proxy.blocked_models;
    let monitored_models = &app_config.scheduled_warmup.monitored_models;
    let groups = cached_quota
        .quota_groups
        .as_deref()
        .filter(|groups| !groups.is_empty());

    if let Some(groups) = groups {
        let pool_models: Vec<String> = cached_quota.models.iter().map(|m| m.name.clone()).collect();
        for group in groups {
            for bucket in &group.buckets {
                if !is_weekly_bucket(&bucket.window, &bucket.bucket_id) {
                    continue;
                }

                let model_to_ping = pick_model_for_group_with_policy(
                    &group.display_name,
                    &bucket.bucket_id,
                    monitored_models,
                    &pool_models,
                    hide_unlisted,
                    blocked_models,
                );
                if model_to_ping.is_empty() {
                    continue;
                }

                // 1. If a known weekly reset deadline has arrived (or is within 60s), always
                //    verify live even if cached remaining_fraction was < 1.0 before reset.
                if let Some(reset_ts) = parse_reset_time_ts(&bucket.reset_time) {
                    if now_ts >= reset_ts - 60 {
                        let key = weekly_warmup_history_key(
                            &acc.email,
                            &bucket.bucket_id,
                            &reset_ts.to_string(),
                        );
                        if !is_warmup_cooldown_active(history, &key, now_ts) {
                            return true;
                        }
                        continue;
                    }
                }

                // 2. Otherwise, check cold-start empty or floating (now + 7d) full weekly buckets.
                if bucket.remaining_fraction >= 0.999 {
                    let observed_ts = bucket
                        .observed_at
                        .map(|ms| ms / 1000)
                        .or(Some(cached_quota.last_updated));
                    if let Some(cycle_id) = weekly_warmup_cycle_id_with_observation(
                        &bucket.reset_time,
                        now_ts,
                        observed_ts,
                    ) {
                        let key =
                            weekly_warmup_history_key(&acc.email, &bucket.bucket_id, &cycle_id);
                        if !is_weekly_cycle_cooldown_active(
                            history,
                            &acc.email,
                            &bucket.bucket_id,
                            &key,
                            &cycle_id,
                            now_ts,
                        ) {
                            return true;
                        }
                    }
                }
            }
        }
        false
    } else {
        let observed_ts = Some(cached_quota.last_updated);
        for model in &cached_quota.models {
            if model.percentage < 100 {
                continue;
            }
            if !monitored_models.contains(&model.name) {
                continue;
            }
            if !quota::is_warmup_model_policy_allowed(&model.name, hide_unlisted, blocked_models) {
                continue;
            }
            let Some(cycle_id) =
                weekly_warmup_cycle_id_with_observation(&model.reset_time, now_ts, observed_ts)
            else {
                continue;
            };
            let key = weekly_warmup_history_key(&acc.email, &model.name, &cycle_id);
            if !is_weekly_cycle_cooldown_active(
                history,
                &acc.email,
                &model.name,
                &key,
                &cycle_id,
                now_ts,
            ) {
                return true;
            }
        }
        false
    }
}

fn should_warmup_after_fetch(
    fresh_quota: &crate::models::QuotaData,
    updated_account: &Account,
    now_ts: i64,
) -> bool {
    !fresh_quota.is_forbidden && quota::is_account_eligible_for_warmup(updated_account, now_ts)
}

/// History keys for depleted weekly buckets whose reset deadline has already passed but whose
/// fresh quota still reports the same stale reset timestamp. Recording a failure cooldown for
/// these keys prevents the 5-minute scheduler from re-polling Google indefinitely.
fn stale_weekly_reset_history_keys(
    email: &str,
    quota_data: &crate::models::QuotaData,
    now_ts: i64,
) -> Vec<String> {
    let Some(groups) = quota_data
        .quota_groups
        .as_deref()
        .filter(|groups| !groups.is_empty())
    else {
        return Vec::new();
    };
    let mut keys = Vec::new();
    for group in groups {
        for bucket in &group.buckets {
            if !is_weekly_bucket(&bucket.window, &bucket.bucket_id)
                || bucket.remaining_fraction >= 0.999
            {
                continue;
            }
            let Some(reset_ts) = parse_reset_time_ts(&bucket.reset_time) else {
                continue;
            };
            if now_ts >= reset_ts {
                keys.push(weekly_warmup_history_key(
                    email,
                    &bucket.bucket_id,
                    &reset_ts.to_string(),
                ));
            }
        }
    }
    keys
}

fn record_stale_weekly_reset_checks(
    email: &str,
    quota_data: &crate::models::QuotaData,
    now_ts: i64,
) {
    let keys = stale_weekly_reset_history_keys(email, quota_data, now_ts);
    if keys.is_empty() {
        return;
    }
    let history_snapshot = {
        let mut history = WARMUP_HISTORY.lock().unwrap_or_else(|e| e.into_inner());
        for key in keys {
            history.insert(warmup_failure_history_key(&key), now_ts);
        }
        history.clone()
    };
    save_warmup_history(&history_snapshot);
}

/// Start smart weekly scheduler
pub fn start_scheduler(
    app_handle: Option<tauri::AppHandle>,
    proxy_state: crate::commands::proxy::ProxyServiceState,
) {
    tauri::async_runtime::spawn(async move {
        logger::log_info(
            "[Scheduler] Weekly Reset Warmup Scheduler started. Monitoring 7-day quota windows...",
        );

        // Scan every 5 minutes (300s) to check for accounts reaching weekly reset time
        let mut interval = time::interval(Duration::from_secs(300));

        loop {
            interval.tick().await;

            // Load configuration
            let Ok(app_config) = config::load_app_config() else {
                continue;
            };

            // Must be enabled by user in Settings and not paused by silent mode
            if !app_config.scheduled_warmup.enabled || config::is_silent_mode_effective(&app_config)
            {
                continue;
            }

            let Ok(accounts) = account::list_accounts() else {
                continue;
            };

            if accounts.is_empty() {
                continue;
            }

            let now_ts = Utc::now().timestamp();
            let history_snapshot = snapshot_warmup_history();
            let mut tasks_to_run = Vec::new();
            let mut warmup_guards = Vec::new();
            let mut persisted_any_quota = false;

            for acc in &accounts {
                if !quota::is_account_eligible_for_warmup(acc, now_ts) {
                    continue;
                }

                // Cached-first screening: avoid unconditionally polling Google for every account
                // every 5 minutes when no weekly bucket is due or uninitialized.
                if !account_needs_live_weekly_check(acc, &app_config, &history_snapshot, now_ts) {
                    continue;
                }

                // Use the standard retry/validation/ban-probe pipeline so scheduler persistence
                // cannot bypass model-scope demotion or validation/forbidden classification.
                let mut fetch_account = acc.clone();
                let Ok(fresh_quota) = account::fetch_quota_with_retry(&mut fetch_account).await
                else {
                    continue;
                };

                // Persist the freshly fetched quota so the live check is not discarded.
                let Ok(updated_account) =
                    account::update_account_quota_internal(&acc.id, fresh_quota.clone(), true)
                else {
                    continue;
                };
                persisted_any_quota = true;

                let fresh_now_ts = Utc::now().timestamp();
                if !should_warmup_after_fetch(&fresh_quota, &updated_account, fresh_now_ts) {
                    continue;
                }

                let current_history = snapshot_warmup_history();
                let candidates = collect_weekly_warmup_candidates(
                    &acc.email,
                    &fresh_quota,
                    &app_config,
                    &current_history,
                    fresh_now_ts,
                );
                record_stale_weekly_reset_checks(&acc.email, &fresh_quota, fresh_now_ts);
                if candidates.is_empty() {
                    continue;
                }
                let Some(in_flight_guard) = try_acquire_warmup_in_flight(&acc.id) else {
                    continue;
                };
                let Ok((token, pid)) = quota::get_valid_token_for_warmup(&updated_account).await
                else {
                    continue;
                };
                for (model_to_ping, history_key) in candidates {
                    tasks_to_run.push((
                        acc.id.clone(),
                        acc.email.clone(),
                        model_to_ping,
                        token.clone(),
                        pid.clone(),
                        history_key,
                    ));
                }
                warmup_guards.push(in_flight_guard);
            }

            if persisted_any_quota {
                crate::modules::log_bridge::emit_accounts_refreshed();
            }

            // Execute weekly warmup tasks
            if !tasks_to_run.is_empty() {
                logger::log_info(&format!(
                    "[Scheduler] 🎯 Reached weekly reset for {} account targets. Triggering warmup...",
                    tasks_to_run.len()
                ));

                let handle_for_warmup = app_handle.clone();
                let state_for_warmup = proxy_state.clone();

                tokio::spawn(async move {
                    let mut circuit_broken_accounts: HashSet<String> = HashSet::new();
                    for (acc_id, email, model, token, pid, history_key) in tasks_to_run {
                        if circuit_broken_accounts.contains(&acc_id) {
                            record_warmup_failure(&history_key, Utc::now().timestamp());
                            continue;
                        }

                        logger::log_info(&format!(
                            "[WeeklyWarmup] 🚀 Triggering weekly warmup for {} @ {}",
                            model, email
                        ));

                        match quota::warmup_model_directly_with_outcome(
                            &token,
                            &model,
                            &pid,
                            &email,
                            100,
                            Some(&acc_id),
                            false,
                        )
                        .await
                        {
                            quota::WarmupAttemptOutcome::Succeeded => {
                                let now = Utc::now().timestamp();
                                record_warmup_history(&history_key, now);
                                logger::log_info(&format!(
                                    "[WeeklyWarmup] ✅ Successfully started weekly timer for {} @ {}",
                                    model, email
                                ));
                            }
                            quota::WarmupAttemptOutcome::CircuitBreak => {
                                record_warmup_failure(&history_key, Utc::now().timestamp());
                                circuit_broken_accounts.insert(acc_id);
                                logger::log_warn(&format!(
                                    "[WeeklyWarmup] Circuit-breaking remaining weekly warmup targets for {} after 403/429 on {}",
                                    email, model
                                ));
                            }
                            quota::WarmupAttemptOutcome::TransientFailure => {
                                record_warmup_failure(&history_key, Utc::now().timestamp());
                            }
                        }
                        tokio::time::sleep(tokio::time::Duration::from_secs(2)).await;
                    }

                    // Warmup outcomes are recorded above; release in-flight guards before
                    // the post-warmup refresh triggers normal recovered-model checks.
                    drop(warmup_guards);

                    // Refresh UI
                    tokio::time::sleep(tokio::time::Duration::from_secs(2)).await;
                    let _ = refresh_quotas_after_warmup(&state_for_warmup, handle_for_warmup).await;
                });
            }

            // Regularly clean up history (keep last 30 days)
            {
                let now_ts = Utc::now().timestamp();
                let mut history = WARMUP_HISTORY.lock().unwrap_or_else(|e| e.into_inner());
                let cutoff = now_ts - 30 * 86400;
                history.retain(|_, &mut ts| ts > cutoff);
            }
        }
    });
}

/// 预热结束后在全局配额刷新互斥锁保护下触发全量刷新；若已有刷新任务在运行中则跳过并返回 `false`。
async fn refresh_quotas_after_warmup(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<tauri::AppHandle>,
) -> bool {
    let Some(_guard) = crate::modules::auto_refresh::try_acquire_refresh_lock() else {
        logger::log_info(
            "[Scheduler] A quota refresh task is already in progress after weekly warmup, skipping duplicate refresh",
        );
        return false;
    };
    let _ = crate::commands::refresh_all_quotas_background_internal(proxy_state, app_handle).await;
    true
}

/// Trigger immediate smart warmup check for a single account (e.g. right after quota refresh).
///
/// Caller must provide an account snapshot with freshly persisted `account.quota`; this path does
/// not make a pre-warmup upstream quota fetch. A per-account in-flight guard prevents duplicate
/// warmups racing with the periodic scheduler.
pub async fn trigger_warmup_for_account(account: &Account) {
    let now_ts = Utc::now().timestamp();
    if !quota::is_account_eligible_for_warmup(account, now_ts) {
        return;
    }

    let Ok(app_config) = config::load_app_config() else {
        return;
    };

    if !app_config.scheduled_warmup.enabled || config::is_silent_mode_effective(&app_config) {
        return;
    }

    let Some(cached_quota) = account.quota.as_ref() else {
        return;
    };
    if cached_quota.is_forbidden {
        return;
    }

    let history_snapshot = snapshot_warmup_history();
    let candidates = collect_weekly_warmup_candidates(
        &account.email,
        cached_quota,
        &app_config,
        &history_snapshot,
        now_ts,
    );
    if candidates.is_empty() {
        record_stale_weekly_reset_checks(&account.email, cached_quota, now_ts);
        return;
    }

    let Some(_in_flight_guard) = try_acquire_warmup_in_flight(&account.id) else {
        return;
    };
    let Ok((token, pid)) = quota::get_valid_token_for_warmup(account).await else {
        return;
    };

    let mut any_succeeded = false;
    for (model_to_ping, history_key) in candidates {
        match quota::warmup_model_directly_with_outcome(
            &token,
            &model_to_ping,
            &pid,
            &account.email,
            100,
            Some(&account.id),
            false,
        )
        .await
        {
            quota::WarmupAttemptOutcome::Succeeded => {
                any_succeeded = true;
                record_warmup_history(&history_key, Utc::now().timestamp());
            }
            quota::WarmupAttemptOutcome::CircuitBreak => {
                record_warmup_failure(&history_key, Utc::now().timestamp());
                logger::log_warn(&format!(
                    "[WeeklyWarmup] Circuit-breaking remaining buckets for {} after 403/429 on {}",
                    account.email, model_to_ping
                ));
                break;
            }
            quota::WarmupAttemptOutcome::TransientFailure => {
                record_warmup_failure(&history_key, Utc::now().timestamp());
            }
        }
    }

    if any_succeeded {
        tokio::time::sleep(tokio::time::Duration::from_secs(2)).await;
        let mut refresh_account = account.clone();
        if let Ok(updated_quota) = account::fetch_quota_with_retry(&mut refresh_account).await {
            let _ = account::update_account_quota_internal(&account.id, updated_quota, true);
            crate::modules::log_bridge::emit_accounts_refreshed();
        }
    }
}
