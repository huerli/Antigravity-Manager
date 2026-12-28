use crate::models::{Account, AppConfig, QuotaData};
use crate::modules;
use std::path::{Path, PathBuf};
use tauri::{Emitter, Manager};

// 导出 proxy 命令
pub mod proxy;
// 导出 autostart 命令
pub mod autostart;
// 导出 cloudflared 命令
pub mod cloudflared;
// 导出 user_token 命令
pub mod user_token;
// 导出 patch 命令
pub mod patch;
pub use patch::*;

/// 列出所有账号
#[tauri::command]
pub async fn list_unreadable_accounts() -> Result<Vec<modules::account::UnreadableAccount>, String>
{
    tokio::task::spawn_blocking(modules::account::list_unreadable_accounts)
        .await
        .map_err(|e| format!("Account status task failed: {}", e))?
}

#[tauri::command]
pub async fn list_accounts(
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
) -> Result<Vec<Account>, String> {
    let mut accounts = tokio::task::spawn_blocking(move || modules::list_accounts())
        .await
        .unwrap_or_else(|_| Err("Task panicked".to_string()))?;

    // [FIX #3726] 冷启动零等待：优先以 try_read 非阻塞获取 TokenManager 运行时状态
    // 若服务启动初期持有写锁，绝不阻塞 list_accounts 磁盘列表向前端的毫秒级直出
    let token_manager = {
        if let Ok(instance_lock) = proxy_state.instance.try_read() {
            if let Some(instance) = instance_lock.as_ref() {
                Some(instance.token_manager.clone())
            } else if let Ok(admin_lock) = proxy_state.admin_server.try_read() {
                admin_lock
                    .as_ref()
                    .map(|a| a.axum_server.token_manager.clone())
            } else {
                None
            }
        } else if let Ok(admin_lock) = proxy_state.admin_server.try_read() {
            admin_lock
                .as_ref()
                .map(|a| a.axum_server.token_manager.clone())
        } else {
            None
        }
    };

    if let Some(tm) = token_manager {
        for account in &mut accounts {
            let qos_state = tm.qos_guardian.get_state(&account.id);
            account.qos_status = match qos_state {
                crate::proxy::qos_guardian::AccountQoSState::Suspicious { .. } => {
                    Some("suspicious".to_string())
                }
                crate::proxy::qos_guardian::AccountQoSState::Jailed { .. } => {
                    Some("jailed".to_string())
                }
                crate::proxy::qos_guardian::AccountQoSState::Probing { .. } => {
                    Some("probing".to_string())
                }
                crate::proxy::qos_guardian::AccountQoSState::HalfOpen { .. } => {
                    Some("half_open".to_string())
                }
                crate::proxy::qos_guardian::AccountQoSState::Healthy => None,
            };
            account.qos_reset_seconds = tm.qos_guardian.get_jailed_remaining_seconds(&account.id);

            if let Some(reset_secs) = tm.get_rate_limit_reset_seconds(&account.id) {
                if reset_secs > 0 {
                    let reset_iso = chrono::DateTime::<chrono::Utc>::from_timestamp(
                        chrono::Utc::now().timestamp() + reset_secs as i64,
                        0,
                    )
                    .map(|dt| dt.to_rfc3339())
                    .unwrap_or_default();

                    if let Some(ref mut quota_data) = account.quota {
                        for model in &mut quota_data.models {
                            model.percentage = 0;
                            model.reset_time = reset_iso.clone();
                        }
                    }
                }
            }
        }
    }

    Ok(accounts)
}

/// 添加账号
#[tauri::command]
pub async fn add_account(
    app: tauri::AppHandle,
    _email: String,
    refresh_token: String,
    proxy_id: Option<String>,
    strict_proxy: Option<bool>,
) -> Result<Account, String> {
    let service = modules::account_service::AccountService::new(
        crate::modules::integration::SystemManager::Desktop(app.clone()),
    );

    let proxy_options = crate::proxy::proxy_pool::AddAccountProxyOptions {
        proxy_id,
        strict_proxy: strict_proxy.unwrap_or(false),
    };
    let account = service
        .add_account_with_options(&refresh_token, proxy_options)
        .await?;

    // 配额刷新（含封号探针）已由 AccountService 内部统一走 fetch_quota_with_retry，
    // 这里只同步托盘与反代账号池，避免重复探针/重复拉取配额。
    crate::modules::tray::update_tray_menus(&app);

    // 重载账号池
    let _ = crate::commands::proxy::reload_proxy_accounts(
        app.state::<crate::commands::proxy::ProxyServiceState>(),
    )
    .await;

    Ok(account)
}

/// [NEW #3726] 批量异步高性能导入账号
#[tauri::command]
pub async fn batch_import_accounts(
    app: tauri::AppHandle,
    entries: Vec<crate::models::ImportAccountEntry>,
) -> Result<crate::models::BatchImportResult, String> {
    let result = crate::modules::account::batch_import_accounts_logic(Some(&app), entries).await?;

    // 批量导入完成后，单次重载代理池
    let _ = crate::commands::proxy::reload_proxy_accounts(
        app.state::<crate::commands::proxy::ProxyServiceState>(),
    )
    .await;

    Ok(result)
}

/// 批量删除账号
#[tauri::command]
pub async fn delete_accounts(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    account_ids: Vec<String>,
) -> Result<(), String> {
    modules::logger::log_info(&format!(
        "收到批量删除请求，共 {} 个账号",
        account_ids.len()
    ));
    modules::account::delete_accounts(&account_ids).map_err(|e| {
        modules::logger::log_error(&format!("批量删除失败: {}", e));
        e
    })?;

    // 强制同步托盘
    crate::modules::tray::update_tray_menus(&app);

    // Reload token pool
    let _ = crate::commands::proxy::reload_proxy_accounts(proxy_state).await;

    Ok(())
}

/// 切换账号
#[tauri::command]
pub async fn switch_account(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    account_id: String,
    target_ide: Option<String>,
) -> Result<(), String> {
    let service = modules::account_service::AccountService::new(
        crate::modules::integration::SystemManager::Desktop(app.clone()),
    );

    service
        .switch_account(&account_id, target_ide.as_deref())
        .await?;

    // 同步托盘
    crate::modules::tray::update_tray_menus(&app);

    // [FIX #820] Notify proxy to clear stale session bindings and reload accounts
    let _ = crate::commands::proxy::reload_proxy_accounts(proxy_state).await;

    Ok(())
}

/// 获取当前账号
#[tauri::command]
pub async fn get_current_account() -> Result<Option<Account>, String> {
    // println!("🚀 Backend Command: get_current_account called"); // Commented out to reduce noise for frequent calls, relies on frontend log for frequency
    // Actually user WANTS to see it.
    modules::logger::log_info("Backend Command: get_current_account called");

    let account_id = modules::get_current_account_id()?;

    if let Some(id) = account_id {
        // modules::logger::log_info(&format!("   Found current account ID: {}", id));
        modules::load_account(&id).map(Some)
    } else {
        modules::logger::log_info("   No current account set");
        Ok(None)
    }
}

#[derive(serde::Serialize)]
pub struct ClientStatusResponse {
    #[serde(flatten)]
    status: crate::models::ActiveClientsStatus,
    classic_version: Option<String>,
}

#[tauri::command]
pub async fn get_active_clients_status() -> Result<ClientStatusResponse, String> {
    tokio::task::spawn_blocking(|| {
        let status = modules::account::detect_active_clients_status()?;
        let classic_version = modules::version::get_antigravity_version(Some("classic"))
            .ok()
            .map(|v| v.short_version);
        Ok(ClientStatusResponse {
            status,
            classic_version,
        })
    })
    .await
    .unwrap_or_else(|_| Err("Task panicked".to_string()))
}

/// 导出账号（包含 refresh_token）
use crate::models::AccountExportResponse;

#[tauri::command]
pub async fn export_accounts(account_ids: Vec<String>) -> Result<AccountExportResponse, String> {
    tokio::task::spawn_blocking(move || modules::account::export_accounts_by_ids(&account_ids))
        .await
        .unwrap_or_else(|_| Err("Task panicked".to_string()))
}

/// 内部辅助功能：在添加或导入账号后自动刷新一次额度
async fn internal_refresh_account_quota(
    app: &tauri::AppHandle,
    account: &mut Account,
) -> Result<QuotaData, String> {
    modules::logger::log_info(&format!("自动触发刷新配额: {}", account.email));

    // 使用带重试的查询 (Shared logic)
    match modules::account::fetch_quota_with_retry(account).await {
        Ok(quota) => {
            // 更新账号配额
            let _ = modules::update_account_quota(&account.id, quota.clone());
            // 更新托盘菜单
            crate::modules::tray::update_tray_menus(app);
            Ok(quota)
        }
        Err(e) => {
            modules::logger::log_warn(&format!("自动刷新配额失败 ({}): {}", account.email, e));
            Err(e.to_string())
        }
    }
}

/// 查询账号配额
#[tauri::command]
pub async fn fetch_account_quota(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    account_id: String,
) -> crate::error::AppResult<QuotaData> {
    modules::logger::log_info(&format!("手动刷新配额请求: {}", account_id));
    let mut account =
        modules::load_account(&account_id).map_err(crate::error::AppError::Account)?;

    // 单账号手动刷新（显式用户意图）：强制执行最新封禁探针
    let mut quota = modules::account::fetch_quota_with_retry_forced(&mut account).await?;

    // 4. 更新账号配额
    modules::update_account_quota(&account_id, quota.clone())
        .map_err(crate::error::AppError::Account)?;

    quota.ensure_subscription_tier();

    crate::modules::tray::update_tray_menus(&app);

    // 5. 同步到运行中的反代服务（如果已启动，覆盖 instance 与 admin_server）
    for tm in proxy_state.active_token_managers().await {
        if quota.models.iter().any(|model| model.percentage > 0) {
            tm.clear_rate_limit_memory(&account_id);
        }
        let _ = tm.reload_account(&account_id).await;

        // Blend TokenManager lockout state only for models that are still 0%
        if let Some(reset_secs) = tm.get_rate_limit_reset_seconds(&account_id) {
            if reset_secs > 0 {
                let reset_iso = chrono::DateTime::<chrono::Utc>::from_timestamp(
                    chrono::Utc::now().timestamp() + reset_secs as i64,
                    0,
                )
                .map(|dt| dt.to_rfc3339())
                .unwrap_or_default();

                for model in &mut quota.models {
                    if model.percentage == 0 {
                        model.reset_time = reset_iso.clone();
                    }
                }
            }
        }
    }

    Ok(quota)
}

pub use modules::account::RefreshStats;

/// 刷新所有账号配额 (内部实现)
pub async fn refresh_all_quotas_internal(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<tauri::AppHandle>,
) -> Result<RefreshStats, String> {
    refresh_all_quotas_with_options(proxy_state, app_handle, true).await
}

/// 后台自动/启动/调度刷新全部配额（跳过已因 invalid_grant 等停用的账号）
pub async fn refresh_all_quotas_background_internal(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<tauri::AppHandle>,
) -> Result<RefreshStats, String> {
    refresh_all_quotas_with_options(proxy_state, app_handle, false).await
}

async fn refresh_all_quotas_with_options(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<tauri::AppHandle>,
    include_disabled: bool,
) -> Result<RefreshStats, String> {
    let stats = if include_disabled {
        modules::account::refresh_all_quotas_logic().await?
    } else {
        modules::account::refresh_all_quotas_background_logic().await?
    };

    // 记录刷新完成时间戳，供后台自动刷新调度器对齐周期 (Fixes #3958)
    modules::auto_refresh::record_refresh_timestamp(chrono::Utc::now().timestamp());

    // 同步到运行中的反代服务（如果已启动，覆盖 instance 与 admin_server）
    for tm in proxy_state.active_token_managers().await {
        let _ = tm.reload_all_accounts().await;
    }

    // 发送全局刷新事件给 UI 并刷新托盘状态栏配额 (Fixes #4048)
    if let Some(handle) = app_handle.as_ref() {
        use tauri::Emitter;
        let _ = handle.emit("accounts://refreshed", ());
        crate::modules::tray::update_tray_menus(handle);
    }

    // 多端配额耗尽自动热切换检查与执行
    if let Err(e) =
        crate::modules::auto_switch::check_and_auto_switch_all(proxy_state, app_handle.as_ref())
            .await
    {
        modules::logger::log_error(&format!("[AutoSwitch] Post-refresh check failed: {}", e));
    }

    // 后端蹬额度模式自动恢复检查（确保轻量模式关窗后仍能及时恢复优先级）
    let _ =
        crate::modules::pedal_mode::check_and_auto_recover(proxy_state, app_handle.as_ref()).await;

    Ok(stats)
}

/// 仅刷新当前/活跃账号配额（桌面端当前激活账号 + 近期活跃代理账号，Ref #4206）
pub async fn refresh_active_quotas_internal(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<tauri::AppHandle>,
    active_window_secs: i64,
) -> Result<RefreshStats, String> {
    let now = chrono::Utc::now().timestamp();
    let mut active_client_ids = std::collections::HashSet::new();
    if let Some(id) = modules::account::get_current_account_id().ok().flatten() {
        active_client_ids.insert(id);
    }
    if let Ok(status) = modules::account::detect_active_clients_status() {
        for id in [
            status.classic_account_id,
            status.ide_account_id,
            status.acp_account_id,
            status.agy_account_id,
        ]
        .into_iter()
        .flatten()
        {
            active_client_ids.insert(id);
        }
    }
    let accounts = modules::account::list_accounts()?;

    let mut active_accounts = Vec::new();
    for acc in accounts {
        let is_current = active_client_ids.contains(&acc.id);
        let is_recently_used = !acc.disabled
            && !acc.proxy_disabled
            && !acc.banned
            && acc.last_used > 0
            && now.saturating_sub(acc.last_used) <= active_window_secs.max(60);
        if is_current || is_recently_used {
            active_accounts.push(acc);
        }
    }

    let total = active_accounts.len();
    if total == 0 {
        return Ok(RefreshStats {
            total: 0,
            success: 0,
            failed: 0,
            details: Vec::new(),
        });
    }

    let mut success = 0usize;
    let mut failed = 0usize;
    let mut details = Vec::new();

    for mut acc in active_accounts {
        match modules::account::fetch_quota_with_retry_ext(&mut acc, false).await {
            Ok(quota) => {
                if let Err(e) =
                    modules::account::update_account_quota_internal(&acc.id, quota, true)
                {
                    failed += 1;
                    details.push(format!("{}: save failed ({})", acc.email, e));
                } else {
                    success += 1;
                }
            }
            Err(e) => {
                failed += 1;
                details.push(format!("{}: {}", acc.email, e));
            }
        }
    }

    for tm in proxy_state.active_token_managers().await {
        let _ = tm.reload_all_accounts().await;
    }

    if let Some(handle) = app_handle.as_ref() {
        use tauri::Emitter;
        let _ = handle.emit("accounts://refreshed", ());
        crate::modules::tray::update_tray_menus(handle);
    }

    if let Err(e) =
        crate::modules::auto_switch::check_and_auto_switch_all(proxy_state, app_handle.as_ref())
            .await
    {
        modules::logger::log_error(&format!("[AutoSwitch] Active-refresh check failed: {}", e));
    }

    let _ =
        crate::modules::pedal_mode::check_and_auto_recover(proxy_state, app_handle.as_ref()).await;

    Ok(RefreshStats {
        total,
        success,
        failed,
        details,
    })
}

/// 仅定向刷新指定账号集合的配额（用于倒计时归零后的单账号补刷，不重置全量/活跃定时锚点）
pub async fn refresh_accounts_quotas_targeted_internal(
    proxy_state: &crate::commands::proxy::ProxyServiceState,
    app_handle: Option<tauri::AppHandle>,
    account_ids: &[String],
) -> Result<RefreshStats, String> {
    let stats = modules::account::refresh_accounts_quotas_by_ids(account_ids).await?;

    for tm in proxy_state.active_token_managers().await {
        let _ = tm.reload_all_accounts().await;
    }

    if let Some(handle) = app_handle.as_ref() {
        use tauri::Emitter;
        let _ = handle.emit("accounts://refreshed", ());
        crate::modules::tray::update_tray_menus(handle);
    }

    if let Err(e) =
        crate::modules::auto_switch::check_and_auto_switch_all(proxy_state, app_handle.as_ref())
            .await
    {
        modules::logger::log_error(&format!(
            "[AutoSwitch] Targeted-refresh check failed: {}",
            e
        ));
    }

    let _ =
        crate::modules::pedal_mode::check_and_auto_recover(proxy_state, app_handle.as_ref()).await;

    Ok(stats)
}

/// 刷新所有账号配额 (Tauri Command)
#[tauri::command]
pub async fn refresh_all_quotas(
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    app_handle: tauri::AppHandle,
) -> Result<RefreshStats, String> {
    let _guard = match modules::auto_refresh::try_acquire_refresh_lock() {
        Some(guard) => guard,
        None => {
            return Err("A quota refresh task is already in progress, please wait.".to_string());
        }
    };
    refresh_all_quotas_internal(&proxy_state, Some(app_handle)).await
}
/// 获取设备指纹（当前 storage.json + 账号绑定）
#[tauri::command]
pub async fn get_device_profiles(
    account_id: String,
) -> Result<modules::account::DeviceProfiles, String> {
    tokio::task::spawn_blocking(move || modules::get_device_profiles(&account_id))
        .await
        .map_err(|e| format!("Device profile read task failed: {e}"))?
}

/// 预览生成一个指纹（不落盘）
#[tauri::command]
pub async fn preview_generate_profile() -> Result<crate::models::DeviceProfile, String> {
    Ok(crate::modules::device::generate_profile())
}

/// 使用给定指纹直接绑定
#[tauri::command]
pub async fn bind_device_profile_with_profile(
    account_id: String,
    profile: crate::models::DeviceProfile,
) -> Result<crate::models::DeviceProfile, String> {
    modules::bind_device_profile_with_profile(&account_id, profile, Some("generated".to_string()))
}

/// 恢复最早的 storage.json 备份（近似“原始”状态）
#[tauri::command]
pub async fn restore_original_device() -> Result<String, String> {
    modules::restore_original_device()
}

/// 按版本恢复指纹
#[tauri::command]
pub async fn restore_device_version(
    account_id: String,
    version_id: String,
) -> Result<crate::models::DeviceProfile, String> {
    modules::restore_device_version(&account_id, &version_id)
}

/// 删除历史指纹（baseline 不可删）
#[tauri::command]
pub async fn delete_device_version(account_id: String, version_id: String) -> Result<(), String> {
    modules::delete_device_version(&account_id, &version_id)
}

/// 打开设备存储目录
#[tauri::command]
pub async fn open_device_folder() -> Result<(), String> {
    let directory = tokio::task::spawn_blocking(modules::device::current_storage_dir)
        .await
        .map_err(|e| format!("Storage lookup task failed: {e}"))??;
    open_directory(directory).await
}

async fn open_directory(path: PathBuf) -> Result<(), String> {
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    {
        let path = std::path::absolute(path).map_err(|err| err.to_string())?;
        let url = tauri::Url::from_directory_path(path).map_err(|_| "Invalid directory path")?;
        launch_system_uri(url).await
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    tauri_plugin_opener::open_path(path, None::<&str>).map_err(|err| err.to_string())
}

/// 加载配置
#[tauri::command]
pub async fn load_config() -> Result<AppConfig, String> {
    modules::load_app_config()
}

/// 兼容别名：获取配置 (load_config)
#[tauri::command]
pub async fn get_config() -> Result<AppConfig, String> {
    load_config().await
}

/// 保存配置
#[tauri::command]
pub async fn save_config(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    mut config: AppConfig,
) -> Result<AppConfig, String> {
    let _publication = modules::config::lock_config_publication().await?;
    // 确保保存的 User-Agent 满足最低版本要求 (>= 4.3.0) 避免上游拒绝
    if let Some(ref ua) = config.proxy.user_agent_override {
        config.proxy.user_agent_override = Some(crate::constants::sanitize_egress_user_agent(ua));
    }
    if let Some(ref ua) = config.proxy.saved_user_agent {
        config.proxy.saved_user_agent = Some(crate::constants::sanitize_egress_user_agent(ua));
    }

    let config = modules::config::save_generic_app_config(config)?;

    crate::modules::logger::set_internal_error_log_budget_bytes(
        config.proxy.internal_error_log_retention.budget_bytes(),
    );
    if let Err(e) =
        tokio::task::spawn_blocking(crate::modules::logger::apply_internal_error_log_retention)
            .await
            .map_err(|e| e.to_string())?
    {
        tracing::warn!("Failed to apply internal error log retention: {}", e);
    }

    // The tray and main window both consume the saved configuration.
    let _ = app.emit("config://updated", ());

    // 同步全局内存配置（无论反代服务当前是否处于运行状态）
    crate::modules::hub_version::update_hub_fingerprint(
        config.proxy.hub_version.as_deref(),
        config.proxy.hub_cl.as_deref(),
        config.proxy.hub_platform.as_deref(),
    );
    crate::proxy::update_thinking_budget_config(config.proxy.thinking_budget.clone());
    crate::proxy::update_global_system_prompt_config(config.proxy.global_system_prompt.clone());
    crate::proxy::mappers::prompt_sanitizer::PromptSanitizer::update_prompt_rewrite_config(
        &config.proxy.prompt_rewrite,
    );
    crate::proxy::pipeline::rotation::set_request_429_grace_ms(
        config.proxy.scheduling.resolve_request_429_grace_ms(),
    );
    crate::proxy::update_image_thinking_mode(config.proxy.image_thinking_mode.clone());
    crate::proxy::update_multimodal_config(config.proxy.multimodal.clone());
    crate::proxy::update_stream_timeout_config(config.proxy.stream_timeouts.clone());
    crate::proxy::update_upload_timeout_config(config.proxy.upload_timeouts.clone());
    crate::proxy::config::update_global_audit_config(
        config.proxy.experimental.payload_storage_mode.clone(),
        config.proxy.experimental.log_retention_days,
        config.proxy.experimental.thinking_store_enabled,
        config.proxy.experimental.thinking_retention_days,
        Some(config.proxy.experimental.thinking_max_memory_turns),
        Some(config.proxy.experimental.enable_global_compaction_strip),
    );
    crate::proxy::config::set_request_type_mode(&config.proxy.experimental.request_type_mode);
    crate::proxy::config::set_auto_ban_probe_on_quota(
        config.proxy.experimental.auto_ban_probe_on_quota,
    );

    // 同步监控开关与健康检查日志捕获开关
    let monitor_lock = proxy_state.monitor.read().await;
    if let Some(monitor) = monitor_lock.as_ref() {
        monitor.set_enabled(config.proxy.enable_logging);
        monitor.set_capture_health_logs(config.proxy.capture_health_logs);
    }

    // 热更新正在运行的服务
    let instance_lock = proxy_state.instance.read().await;
    if let Some(instance) = instance_lock.as_ref() {
        // 更新模型映射
        instance.axum_server.update_mapping(&config.proxy).await;
        // 更新仅暴露真实配额模型开关
        instance
            .axum_server
            .update_only_raw_quota_models(config.proxy.only_raw_quota_models)
            .await;
        // 更新上游代理
        instance
            .axum_server
            .update_proxy(config.proxy.upstream_proxy.clone())
            .await;
        // 更新安全策略 (auth)
        instance.axum_server.update_security(&config.proxy).await;
        // 更新实验性配置
        instance
            .axum_server
            .update_experimental(&config.proxy)
            .await;
        // 更新调试日志配置
        instance
            .axum_server
            .update_debug_logging(&config.proxy)
            .await;
        // [NEW] 更新 User-Agent 配置
        instance.axum_server.update_user_agent(&config.proxy).await;
        // 更新 Thinking Budget 配置
        crate::proxy::update_thinking_budget_config(config.proxy.thinking_budget.clone());
        // [NEW] 更新全局系统提示词配置
        crate::proxy::update_global_system_prompt_config(config.proxy.global_system_prompt.clone());
        crate::proxy::mappers::prompt_sanitizer::PromptSanitizer::update_prompt_rewrite_config(
            &config.proxy.prompt_rewrite,
        );
        // [NEW] 更新全局图像思维模式配置
        crate::proxy::update_image_thinking_mode(config.proxy.image_thinking_mode.clone());
        crate::proxy::update_multimodal_config(config.proxy.multimodal.clone());
        crate::proxy::update_stream_timeout_config(config.proxy.stream_timeouts.clone());
        crate::proxy::update_upload_timeout_config(config.proxy.upload_timeouts.clone());
        crate::proxy::config::update_global_audit_config(
            config.proxy.experimental.payload_storage_mode.clone(),
            config.proxy.experimental.log_retention_days,
            config.proxy.experimental.thinking_store_enabled,
            config.proxy.experimental.thinking_retention_days,
            Some(config.proxy.experimental.thinking_max_memory_turns),
            Some(config.proxy.experimental.enable_global_compaction_strip),
        );
        crate::proxy::config::set_request_type_mode(&config.proxy.experimental.request_type_mode);
        crate::proxy::config::set_auto_ban_probe_on_quota(
            config.proxy.experimental.auto_ban_probe_on_quota,
        );
        // 更新代理池配置
        instance
            .axum_server
            .update_proxy_pool(config.proxy.proxy_pool.clone())
            .await;
        // 更新 QoS 自动限流进小黑屋机制开关
        instance
            .axum_server
            .update_qos_auto_jail(config.proxy.qos_auto_jail);
        instance
            .token_manager
            .set_silent_mode(crate::modules::config::is_silent_mode_effective(&config));
        // 更新调度策略配置
        instance
            .token_manager
            .update_sticky_config(config.proxy.scheduling.clone())
            .await;
        // 更新熔断配置
        instance
            .token_manager
            .update_circuit_breaker_config(config.circuit_breaker.clone())
            .await;
        tracing::debug!("已同步热更新反代服务配置");
    }

    // [FIX #3280, #3285] 同步热更新管理服务 (Admin Server)，确保在仅运行管理端或服务未手动启动时配置立即生效
    let admin_lock = proxy_state.admin_server.read().await;
    if let Some(admin) = admin_lock.as_ref() {
        admin.axum_server.update_mapping(&config.proxy).await;
        admin
            .axum_server
            .update_only_raw_quota_models(config.proxy.only_raw_quota_models)
            .await;
        admin
            .axum_server
            .update_proxy(config.proxy.upstream_proxy.clone())
            .await;
        admin.axum_server.update_security(&config.proxy).await;
        admin.axum_server.update_experimental(&config.proxy).await;
        admin.axum_server.update_debug_logging(&config.proxy).await;
        admin.axum_server.update_user_agent(&config.proxy).await;
        admin
            .axum_server
            .update_proxy_pool(config.proxy.proxy_pool.clone())
            .await;
        // 更新 QoS 自动限流进小黑屋机制开关
        admin
            .axum_server
            .update_qos_auto_jail(config.proxy.qos_auto_jail);
        admin
            .axum_server
            .token_manager
            .set_silent_mode(crate::modules::config::is_silent_mode_effective(&config));
        admin
            .axum_server
            .token_manager
            .update_sticky_config(config.proxy.scheduling.clone())
            .await;
        admin
            .axum_server
            .token_manager
            .update_circuit_breaker_config(config.circuit_breaker.clone())
            .await;
        tracing::debug!("已同步热更新管理服务器 (Admin Server) 配置");
    }

    // [NEW Issue #4004] 同步热更新所有活跃 TokenManager 的模型账号绑定规则
    for tm in proxy_state.active_token_managers().await {
        tm.update_model_bindings(config.proxy.model_bindings.clone())
            .await;
    }

    Ok(config)
}

// --- OAuth 命令 ---

/// Use the system URI handler without leaving a detached launcher child in the app.
#[tauri::command]
pub async fn open_account_link(url: tauri::Url) -> Result<(), String> {
    if url.scheme() != "https" || !url.username().is_empty() || url.password().is_some() {
        return Err("Invalid account URL".into());
    }
    launch_system_uri(url).await
}

async fn launch_system_uri(url: tauri::Url) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        use gtk::gio::{AppInfo, AppLaunchContext};
        tokio::task::spawn_blocking(move || {
            AppInfo::launch_default_for_uri(url.as_str(), None::<&AppLaunchContext>)
                .map_err(|err| err.to_string())
        })
        .await
        .map_err(|err| err.to_string())?
    }
    #[cfg(target_os = "macos")]
    {
        let status = tokio::process::Command::new("/usr/bin/open")
            .arg(url.as_str())
            .status()
            .await
            .map_err(|err| err.to_string())?;
        if status.success() {
            Ok(())
        } else {
            Err(status.to_string())
        }
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos")))]
    tauri_plugin_opener::open_url(url.as_str(), None::<String>).map_err(|err| err.to_string())
}

/// 完成 OAuth 授权（不自动打开浏览器）
#[tauri::command]
pub async fn complete_oauth_login(app_handle: tauri::AppHandle) -> Result<Account, String> {
    modules::logger::log_info("完成 OAuth 授权流程 (manual)...");
    let service = modules::account_service::AccountService::new(
        crate::modules::integration::SystemManager::Desktop(app_handle.clone()),
    );

    let mut account = service.complete_oauth_login().await?;

    // 自动触发刷新额度
    let _ = internal_refresh_account_quota(&app_handle, &mut account).await;

    // Reload token pool
    let _ = crate::commands::proxy::reload_proxy_accounts(
        app_handle.state::<crate::commands::proxy::ProxyServiceState>(),
    )
    .await;

    Ok(account)
}

/// 预生成 OAuth 授权链接 (不打开浏览器)
#[tauri::command]
pub async fn prepare_oauth_url(
    app_handle: tauri::AppHandle,
    oauth_client_key: Option<String>,
    proxy_id: Option<String>,
    strict_proxy: Option<bool>,
) -> Result<String, String> {
    let service = modules::account_service::AccountService::new(
        crate::modules::integration::SystemManager::Desktop(app_handle.clone()),
    );
    let proxy_options = crate::proxy::proxy_pool::AddAccountProxyOptions {
        proxy_id,
        strict_proxy: strict_proxy.unwrap_or(false),
    };
    service
        .prepare_oauth_url_with_options(oauth_client_key, proxy_options)
        .await
}

#[tauri::command]
pub async fn cancel_oauth_login() -> Result<(), String> {
    modules::oauth_server::cancel_oauth_flow();
    Ok(())
}

/// 手动提交 OAuth Code (用于 Docker/远程环境无法自动回调时)
#[tauri::command]
pub async fn submit_oauth_code(
    app_handle: tauri::AppHandle,
    code: String,
    state: Option<String>,
    proxy_id: Option<String>,
    strict_proxy: Option<bool>,
) -> Result<crate::models::Account, String> {
    modules::logger::log_info("收到手动提交 OAuth Code 请求");
    let service = modules::account_service::AccountService::new(
        crate::modules::integration::SystemManager::Desktop(app_handle),
    );
    let override_opts = if proxy_id.is_some() || strict_proxy.is_some() {
        Some(crate::proxy::proxy_pool::AddAccountProxyOptions {
            proxy_id,
            strict_proxy: strict_proxy.unwrap_or(false),
        })
    } else {
        None
    };
    service
        .submit_oauth_code_with_options(code, state, override_opts)
        .await
}

// --- 导入命令 ---

#[tauri::command]
pub async fn import_from_db(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    target_ide: Option<String>,
) -> Result<Vec<Account>, String> {
    let imported_accounts =
        modules::migration::import_all_local_accounts(target_ide.as_deref()).await?;

    if let Some(first_acc) = imported_accounts.first() {
        let account_id = first_acc.id.clone();
        let _ = modules::account::set_current_account_id_with_target(
            &account_id,
            target_ide.as_deref(),
        );
    }

    for mut account in imported_accounts.clone() {
        let _ = internal_refresh_account_quota(&app, &mut account).await;
    }

    crate::modules::tray::update_tray_menus(&app);
    let _ = crate::commands::proxy::reload_proxy_accounts(proxy_state).await;

    Ok(imported_accounts)
}

#[tauri::command]
#[allow(dead_code)]
pub async fn import_custom_db(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    path: String,
) -> Result<Account, String> {
    // 调用重构后的自定义导入函数
    let mut account = modules::migration::import_from_custom_db_path(path).await?;

    // 自动设为当前账号
    let account_id = account.id.clone();
    modules::account::set_current_account_id(&account_id)?;

    // 自动触发刷新额度（静默常驻模式下仅本地切换同步，不发送自动配额查询）
    if !crate::modules::config::is_silent_mode_enabled() {
        let _ = internal_refresh_account_quota(&app, &mut account).await;
    }

    // 刷新托盘图标展示
    crate::modules::tray::update_tray_menus(&app);

    // Reload token pool
    let _ = crate::commands::proxy::reload_proxy_accounts(proxy_state).await;

    Ok(account)
}

fn resolve_existing_or_parent(path: &Path) -> Result<PathBuf, String> {
    if path.exists() {
        return path
            .canonicalize()
            .map_err(|e| format!("failed_to_resolve_path: {}", e));
    }

    let parent = path
        .parent()
        .ok_or_else(|| "invalid_path: missing parent directory".to_string())?;
    let canonical_parent = parent
        .canonicalize()
        .map_err(|e| format!("failed_to_resolve_parent: {}", e))?;
    let file_name = path
        .file_name()
        .ok_or_else(|| "invalid_path: missing file name".to_string())?;
    Ok(canonical_parent.join(file_name))
}

fn is_sensitive_path(path: &Path) -> bool {
    let lower = path.to_string_lossy().to_ascii_lowercase();
    let sensitive_prefixes = [
        "/etc/",
        "/var/spool/cron",
        "/root/",
        "/proc/",
        "/sys/",
        "/dev/",
        "c:\\windows",
        "c:\\program files",
        "c:\\program files (x86)",
        "c:\\users\\administrator",
        "c:\\pagefile.sys",
    ];

    sensitive_prefixes
        .iter()
        .any(|prefix| lower == *prefix || lower.starts_with(prefix))
}

fn validate_user_json_path(path: &str, must_exist: bool) -> Result<PathBuf, String> {
    let requested = PathBuf::from(path);
    if requested.as_os_str().is_empty() {
        return Err("invalid_path: empty path".to_string());
    }
    if !requested.is_absolute() {
        return Err("invalid_path: absolute path is required".to_string());
    }

    let resolved = resolve_existing_or_parent(&requested)?;
    if is_sensitive_path(&resolved) {
        return Err("security_denied: sensitive system path is not allowed".to_string());
    }

    let is_json = resolved
        .extension()
        .and_then(|ext| ext.to_str())
        .map(|ext| ext.eq_ignore_ascii_case("json"))
        .unwrap_or(false);
    if !is_json {
        return Err("invalid_path: only .json files are allowed".to_string());
    }

    if must_exist {
        let metadata = std::fs::metadata(&resolved)
            .map_err(|e| format!("failed_to_read_file_metadata: {}", e))?;
        if !metadata.is_file() {
            return Err("invalid_path: expected a regular file".to_string());
        }
    }

    Ok(resolved)
}

/// 保存文本文件 (绕过前端 Scope 限制)
#[tauri::command]
pub async fn save_text_file(path: String, content: String) -> Result<(), String> {
    let path = validate_user_json_path(&path, false)?;
    std::fs::write(&path, content).map_err(|e| format!("写入文件失败: {}", e))
}

/// 读取文本文件 (绕过前端 Scope 限制)
#[tauri::command]
pub async fn read_text_file(path: String) -> Result<String, String> {
    let path = validate_user_json_path(&path, true)?;
    std::fs::read_to_string(&path).map_err(|e| format!("读取文件失败: {}", e))
}

/// 清理日志缓存
#[tauri::command]
pub async fn clear_log_cache() -> Result<(), String> {
    modules::logger::clear_logs()
}

/// 清理 Antigravity 应用缓存
/// 用于解决登录失败、版本验证错误等问题
#[tauri::command]
pub async fn clear_antigravity_cache() -> Result<modules::cache::ClearResult, String> {
    modules::cache::clear_antigravity_cache(None)
}

/// 获取 Antigravity 缓存路径列表（用于预览）
#[tauri::command]
pub async fn get_antigravity_cache_paths() -> Result<Vec<String>, String> {
    Ok(modules::cache::get_existing_cache_paths()
        .into_iter()
        .map(|p| p.to_string_lossy().to_string())
        .collect())
}

/// 打开数据目录
#[tauri::command]
pub async fn open_data_folder() -> Result<(), String> {
    open_directory(modules::account::get_data_dir()?).await
}

/// 获取数据目录绝对路径
#[tauri::command]
pub async fn get_data_dir_path() -> Result<String, String> {
    let path = modules::account::get_data_dir()?;
    Ok(modules::account::format_data_dir_path(&path))
}

/// 内部失败日志当日文件路径（按天滚动 + 容量滑动窗口）
#[tauri::command]
pub async fn get_internal_error_log_path() -> Result<String, String> {
    let path = modules::logger::internal_error_log_path()?;
    Ok(modules::account::format_data_dir_path(&path))
}

#[tauri::command]
pub async fn get_debug_file_usage() -> Result<crate::proxy::debug_logger::DebugFileUsage, String> {
    tokio::task::spawn_blocking(|| {
        let cfg = modules::load_app_config()?.proxy.debug_logging;
        crate::proxy::debug_logger::debug_file_usage(&cfg)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn clear_debug_files(
    expected_dir: String,
) -> Result<crate::proxy::debug_logger::DebugCleanupResult, String> {
    tokio::task::spawn_blocking(move || {
        let cfg = modules::load_app_config()?.proxy.debug_logging;
        crate::proxy::debug_logger::clear_debug_files(&cfg, &expected_dir)
    })
    .await
    .map_err(|e| e.to_string())?
}

/// 内部失败日志当前占用字节数（error.log*）
#[tauri::command]
pub async fn get_internal_error_log_disk_size() -> Result<u64, String> {
    tokio::task::spawn_blocking(modules::logger::internal_error_log_disk_size)
        .await
        .map_err(|e| e.to_string())?
}

/// 选择并迁移数据目录（指针写在家目录，删除旧目录后下次启动仍能找到）
#[tauri::command]
pub async fn set_data_dir(
    path: String,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    cf_state: tauri::State<'_, crate::commands::cloudflared::CloudflaredState>,
) -> Result<String, String> {
    {
        let instance_running = proxy_state.instance.read().await.is_some();
        let mut any_server_running = instance_running;
        if !any_server_running {
            for server in proxy_state.active_axum_servers().await {
                if *server.is_running.read().await {
                    any_server_running = true;
                    break;
                }
            }
        }
        if any_server_running {
            return Err("请先停止 API 反代服务，再迁移数据目录".to_string());
        }
    }
    {
        let lock = cf_state.manager.read().await;
        if let Some(manager) = lock.as_ref() {
            let status = manager.get_status().await;
            if status.running {
                return Err("请先停止 Cloudflared 隧道，再迁移数据目录".to_string());
            }
        }
    }

    let new_path = tokio::task::spawn_blocking(move || {
        modules::account::migrate_data_dir(PathBuf::from(path))
    })
    .await
    .map_err(|e| format!("迁移任务失败: {}", e))??;

    {
        let mut lock = cf_state.manager.write().await;
        *lock = None;
    }

    Ok(modules::account::format_data_dir_path(&new_path))
}

/// 迁移全量数据目录到新路径
#[tauri::command]
pub async fn migrate_data_dir(new_path: String, clean_source: bool) -> Result<(), String> {
    let source_dir = modules::account::get_data_dir()?;
    let target_dir = std::path::PathBuf::from(new_path.trim());

    if target_dir.as_os_str().is_empty() {
        return Err("目标目录路径不能为空".to_string());
    }

    // 规范化路径以防比较失误
    let canonical_source =
        std::fs::canonicalize(&source_dir).unwrap_or_else(|_| source_dir.clone());
    let canonical_target = if target_dir.exists() {
        std::fs::canonicalize(&target_dir).unwrap_or_else(|_| target_dir.clone())
    } else {
        target_dir.clone()
    };

    if canonical_source == canonical_target {
        return Err("目标目录不能与当前数据目录相同".to_string());
    }

    // 检查是否将源目录嵌套复制到自身子目录
    if canonical_target.starts_with(&canonical_source) {
        return Err("目标目录不能位于当前数据目录内部".to_string());
    }

    // 确保目标目录存在
    std::fs::create_dir_all(&target_dir).map_err(|e| format!("创建目标目录失败: {}", e))?;

    let _agy_lock = crate::agy::migration_guard(&source_dir)?;
    if target_dir.join("agy-dispatch").exists() {
        return Err("目标目录已有 AGY 调度数据，请选择空目录".into());
    }
    modules::account::copy_dir_recursive(&source_dir, &target_dir)
        .map_err(|e| format!("复制数据到新目录失败: {}", e))?;

    // 写入持久化自举指针文件
    if let Some(pointer_file) = modules::account::get_data_dir_pointer_file() {
        if let Some(parent) = pointer_file.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        std::fs::write(&pointer_file, target_dir.to_string_lossy().trim())
            .map_err(|e| format!("保存数据目录配置失败: {}", e))?;
    } else {
        return Err("无法获取系统配置目录以保存数据指针".to_string());
    }

    // 若用户选择清理原目录，且原目录不是根目录/系统关键目录
    if clean_source && source_dir.exists() {
        // 安全检查：确保 source_dir 的文件名是 .antigravity_tools 或存在 accounts.json
        let has_accounts = source_dir.join("accounts.json").exists();
        let is_default_name =
            source_dir.file_name().and_then(|n| n.to_str()) == Some(".antigravity_tools");
        if has_accounts || is_default_name {
            if let Err(e) = std::fs::remove_dir_all(&source_dir) {
                tracing::warn!("迁移后清理原数据目录失败 (可能部分文件被占用): {}", e);
            }
        }
    }

    Ok(())
}

/// 显示主窗口。登录项的免打扰启动只跳过这一次自动显示。
#[tauri::command]
pub async fn show_main_window(app: tauri::AppHandle) -> Result<(), String> {
    if crate::modules::startup_quiet::take() {
        tracing::info!("Skipped the automatic first window show for a quiet login launch");
        return Ok(());
    }
    let app_handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        let _ = crate::modules::lightweight::exit_lightweight_mode(&app_handle);
    });
    Ok(())
}

/// 将配置中的主题偏好映射为 Tauri 原生主题。
///
/// 契约：只有显式 `"dark"` / `"light"` 才可覆盖系统外观；`"system"` 及其他回退值必须映射为
/// `None`，以确保 macOS 恢复 `[NSApplication sharedApplication].appearance = nil`、Windows
/// 恢复 `preferred_theme = None`，允许系统深浅色变更持续同步到窗口与 WebView（Fixes #4427）。
#[cfg(not(target_os = "android"))]
fn parse_tauri_theme(theme: &str) -> Option<tauri::Theme> {
    match theme.trim().to_ascii_lowercase().as_str() {
        "dark" => Some(tauri::Theme::Dark),
        "light" => Some(tauri::Theme::Light),
        _ => None, // system default
    }
}

#[cfg(not(target_os = "android"))]
async fn await_main_thread_theme_sync(
    rx: tokio::sync::oneshot::Receiver<Result<(), String>>,
    timeout: std::time::Duration,
) -> Result<(), String> {
    match tokio::time::timeout(timeout, rx).await {
        Ok(Ok(res)) => res,
        Ok(Err(_)) => Err("Native theme update task dropped before completion".to_string()),
        Err(_) => Err("Timed out waiting for native theme update on main thread".to_string()),
    }
}

/// 在主线程同步应用原生应用与既有窗口的主题偏好，确保返回时 macOS `NSApp.appearance`
/// 以及所有窗口的 `current_theme` / Windows `preferred_theme` 均已更新。
#[cfg(not(target_os = "android"))]
async fn sync_native_theme_on_main_thread(
    app: &tauri::AppHandle,
    theme: &str,
) -> Result<(), String> {
    let tauri_theme = parse_tauri_theme(theme);
    let app_handle = app.clone();
    let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();

    app.run_on_main_thread(move || {
        app_handle.set_theme(tauri_theme);
        let mut first_err: Option<String> = None;
        for window in app_handle.webview_windows().values() {
            if let Err(err) = window.set_theme(tauri_theme) {
                if first_err.is_none() {
                    first_err = Some(err.to_string());
                }
            }
        }
        let _ = tx.send(match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        });
    })
    .map_err(|e| e.to_string())?;

    await_main_thread_theme_sync(rx, std::time::Duration::from_secs(2)).await
}

/// 设置窗口/应用主题偏好（"dark" | "light" | "system"）
#[tauri::command]
pub async fn set_window_theme(window: tauri::Window, theme: String) -> Result<(), String> {
    #[cfg(not(target_os = "android"))]
    {
        sync_native_theme_on_main_thread(window.app_handle(), &theme).await
    }
    #[cfg(target_os = "android")]
    {
        let _ = (window, theme);
        Ok(())
    }
}

/// 获取 Antigravity 可执行文件路径
#[tauri::command]
pub async fn get_antigravity_path(bypass_config: Option<bool>) -> Result<String, String> {
    // 1. 优先从配置查询 (除非明确要求绕过)
    if bypass_config != Some(true) {
        if let Ok(config) = crate::modules::config::load_app_config() {
            if let Some(path) = config.antigravity_executable {
                if std::path::Path::new(&path).exists() {
                    return Ok(path);
                }
            }
        }
    }

    // 2. 执行实时探测
    match crate::modules::process::get_antigravity_executable_path(None) {
        Some(path) => Ok(path.to_string_lossy().to_string()),
        None => Err("未找到 Antigravity 安装路径".to_string()),
    }
}

/// 获取 Antigravity CLI (agy) 可执行文件路径
#[tauri::command]
pub async fn get_antigravity_cli_path(bypass_config: Option<bool>) -> Result<String, String> {
    // 1. 优先从配置查询 (除非明确要求绕过)
    if bypass_config != Some(true) {
        if let Ok(config) = crate::modules::config::load_app_config() {
            if let Some(path) = config.antigravity_cli_executable {
                if std::path::Path::new(&path).exists() {
                    return Ok(path);
                }
            }
        }
    }

    // 2. 执行实时探测
    match crate::modules::process::get_antigravity_cli_executable_path() {
        Some(path) => Ok(path.to_string_lossy().to_string()),
        None => Err("未找到 Antigravity CLI (agy) 安装路径".to_string()),
    }
}

/// 获取 Antigravity 启动参数
#[tauri::command]
pub async fn get_antigravity_args() -> Result<Vec<String>, String> {
    match crate::modules::process::get_args_from_running_process(None) {
        Some(args) => Ok(args),
        None => Err("未找到正在运行的 Antigravity 进程".to_string()),
    }
}

/// 检测更新响应结构
pub use crate::modules::update_checker::UpdateInfo;

/// 检测统一发布源更新（保留可选 channel 参数以兼容已有接口）
#[tauri::command]
pub async fn check_for_updates(
    channel: Option<crate::modules::update_checker::UpdateChannel>,
) -> Result<UpdateInfo, String> {
    modules::logger::log_info(&format!(
        "收到前端触发的更新检查请求 (channel={:?})",
        channel
    ));
    if let Some(target_channel) = channel {
        crate::modules::update_checker::check_for_updates_with_channel(target_channel).await
    } else {
        crate::modules::update_checker::check_for_updates().await
    }
}

#[tauri::command]
pub async fn should_check_updates() -> Result<bool, String> {
    let settings = crate::modules::update_checker::load_update_settings()?;
    Ok(crate::modules::update_checker::should_check_for_updates(
        &settings,
    ))
}

#[tauri::command]
pub async fn update_last_check_time() -> Result<(), String> {
    crate::modules::update_checker::update_last_check_time()
}

/// 检测是否通过 Homebrew Cask 安装
#[tauri::command]
pub async fn check_homebrew_installation() -> Result<bool, String> {
    Ok(crate::modules::update_checker::is_homebrew_installed())
}

/// 检测是否以 AppImage 方式运行（Linux 专用）
/// Tauri 的原生更新器在 Linux 上只支持 AppImage，
/// RPM/DEB 安装的用户不应触发原生自动更新以避免 ENOEXEC 错误。
#[tauri::command]
pub async fn check_appimage_installation() -> Result<bool, String> {
    Ok(crate::modules::update_checker::is_appimage_running())
}

/// 通过 Homebrew Cask 升级应用
#[tauri::command]
pub async fn brew_upgrade_cask() -> Result<String, String> {
    modules::logger::log_info("收到前端触发的 Homebrew 升级请求");
    crate::modules::update_checker::brew_upgrade_cask().await
}

/// 获取更新设置
#[tauri::command]
pub async fn get_update_settings() -> Result<crate::modules::update_checker::UpdateSettings, String>
{
    crate::modules::update_checker::load_update_settings()
}

/// 保存更新设置（局部更新：仅覆盖传入字段）
#[tauri::command]
pub async fn save_update_settings(
    settings: crate::modules::update_checker::UpdateSettingsPatch,
) -> Result<(), String> {
    crate::modules::update_checker::patch_update_settings(settings).map(|_| ())
}

/// 切换账号的反代禁用状态
#[tauri::command]
pub async fn toggle_proxy_status(
    app: tauri::AppHandle,
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    account_id: String,
    enable: bool,
    reason: Option<String>,
) -> Result<(), String> {
    modules::logger::log_info(&format!(
        "切换账号反代状态: {} -> {}",
        account_id,
        if enable { "启用" } else { "禁用" }
    ));

    // 1. 调用统一模块更新账号反代状态（同步持久化账号文件与 accounts.json 索引，避免状态漂移）
    modules::account::toggle_proxy_status(&account_id, enable, reason.as_deref())?;

    modules::logger::log_info(&format!(
        "账号反代状态已更新: {} ({})",
        account_id,
        if enable { "已启用" } else { "已禁用" }
    ));

    // 4. 如果反代服务正在运行,立刻同步到所有活跃内存池（覆盖 instance 与 admin_server）
    for tm in proxy_state.active_token_managers().await {
        // 如果禁用的是当前固定账号，则自动关闭固定模式（内存 + 配置持久化）
        if !enable {
            let pref_id = tm.get_preferred_account().await;
            if pref_id.as_deref() == Some(&account_id) {
                tm.set_preferred_account(None).await;

                let _ = crate::modules::config::update_app_config_if(|cfg| {
                    if cfg.proxy.preferred_account_id.as_deref() == Some(&account_id) {
                        cfg.proxy.preferred_account_id = None;
                        true
                    } else {
                        false
                    }
                });
            }
        } else {
            // 手动重新启用时，清理遗留 QoS 隔离/失败计数/模型临时熔断/内存限流锁定
            tm.prepare_manual_enable(&account_id);
        }

        tm.reload_account(&account_id)
            .await
            .map_err(|e| format!("同步账号失败: {}", e))?;
    }

    // 5. 更新托盘菜单
    crate::modules::tray::update_tray_menus(&app);

    Ok(())
}

/// 预热所有可用账号
#[tauri::command]
pub async fn warm_up_all_accounts(
    proxy_state: tauri::State<'_, proxy::ProxyServiceState>,
) -> Result<modules::quota::ManualWarmup, String> {
    // The internal warmup endpoint belongs to the local management server.
    let port = modules::load_app_config()?.proxy.port;
    let ready = proxy_state
        .admin_server
        .read()
        .await
        .as_ref()
        .is_some_and(|s| !s.server_handle.is_finished() && s.axum_server.port == port);
    if !ready {
        return Err("Local warmup service unavailable".into());
    }
    modules::quota::warm_up_all_accounts().await
}

/// 预热指定账号
pub async fn warm_up_account(account_id: String) -> Result<String, String> {
    modules::quota::warm_up_account(&account_id).await
}

/// Save account priority and apply it to the running proxy.
#[tauri::command]
pub async fn update_account_priority(
    proxy_state: tauri::State<'_, crate::commands::proxy::ProxyServiceState>,
    account_id: String,
    priority: u8,
    model_priorities: Option<std::collections::HashMap<String, u8>>,
) -> Result<(), String> {
    let has_model_override = model_priorities.is_some();
    let saved_model_priorities = modules::account::update_account_priority_with_models(
        &account_id,
        priority,
        model_priorities,
    )?;
    for tm in proxy_state.active_token_managers().await {
        tm.update_account_model_priorities(
            &account_id,
            priority,
            if has_model_override {
                Some(saved_model_priorities.clone())
            } else {
                None
            },
        );
    }
    Ok(())
}

pub(crate) fn normalize_and_validate_account_label(
    raw_label: &str,
) -> Result<Option<String>, String> {
    let mut tags: Vec<String> = Vec::new();
    let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

    for segment in raw_label.split([',', '，']) {
        let trimmed = segment.trim();
        if trimmed.is_empty() {
            continue;
        }
        if trimmed.chars().count() > 15 {
            return Err("单个标签长度不能超过15个字符".to_string());
        }
        let key = trimmed.to_lowercase();
        if seen.insert(key) {
            tags.push(trimmed.to_string());
        }
    }

    if tags.is_empty() {
        return Ok(None);
    }
    if tags.len() > 8 {
        return Err("最多只能添加 8 个标签".to_string());
    }
    Ok(Some(tags.join(",")))
}

/// 更新账号自定义标签
#[tauri::command]
pub async fn update_account_label(account_id: String, label: String) -> Result<(), String> {
    let normalized = normalize_and_validate_account_label(&label)?;

    modules::logger::log_info(&format!(
        "更新账号标签: {} -> {:?}",
        account_id,
        normalized.as_deref().unwrap_or("无")
    ));

    let _account_write = modules::account::lock_account_file_updates()?;
    // 1. 读取账号文件
    let data_dir = modules::account::get_data_dir()?;
    let account_path = data_dir
        .join("accounts")
        .join(format!("{}.json", account_id));

    if !account_path.exists() {
        return Err(format!("账号文件不存在: {}", account_id));
    }

    let content =
        std::fs::read_to_string(&account_path).map_err(|e| format!("读取账号文件失败: {}", e))?;

    let mut account_json: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("解析账号文件失败: {}", e))?;

    // 2. 更新 custom_label 字段
    match &normalized {
        None => {
            account_json["custom_label"] = serde_json::Value::Null;
        }
        Some(val) => {
            account_json["custom_label"] = serde_json::Value::String(val.clone());
        }
    }

    // 3. 保存到磁盘
    let json_str = serde_json::to_string_pretty(&account_json)
        .map_err(|e| format!("序列化账号数据失败: {}", e))?;
    crate::utils::fs::write_atomic(&account_path, json_str.as_bytes())
        .map_err(|e| format!("写入账号文件失败: {}", e))?;

    modules::logger::log_info(&format!(
        "账号标签已更新: {} ({})",
        account_id,
        normalized.unwrap_or_else(|| "已清除".to_string())
    ));

    Ok(())
}

// ============================================================================
// Token Statistics Commands
// ============================================================================

#[tauri::command]
pub async fn get_token_stats_model_trend_daily(
    days: i64,
    view_mode: Option<String>,
    start_ts: Option<i64>,
) -> Result<Vec<crate::modules::token_stats::ModelTrendPoint>, String> {
    crate::modules::token_stats::get_model_trend_daily(days, view_mode.as_deref(), start_ts)
}

/// 优雅关闭网关服务并退出应用
#[tauri::command]
pub async fn exit_app(app: tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    crate::linux_display_guard::mark_user_initiated_exit();

    use tauri::Manager;
    tauri::async_runtime::spawn(async move {
        tracing::info!("[Command] 退出应用触发，开始全面清理服务与端口...");
        crate::agy::shutdown().await;

        let state = app.state::<crate::commands::proxy::ProxyServiceState>();
        let cf_state = app.state::<crate::commands::cloudflared::CloudflaredState>();

        // 1. 终止 cloudflared 隧道子进程
        let _ = tokio::time::timeout(std::time::Duration::from_millis(500), cf_state.stop()).await;

        // 2. 停止 Admin Server（关闭 TCP 监听器和所有活动连接）
        if let Ok(mut lock) = tokio::time::timeout(
            std::time::Duration::from_millis(1000),
            state.admin_server.write(),
        )
        .await
        {
            if let Some(admin) = lock.take() {
                admin.stop().await;
            }
        }

        // 3. 停止业务代理实例及后台任务
        if let Ok(mut lock) = tokio::time::timeout(
            std::time::Duration::from_millis(1000),
            state.instance.write(),
        )
        .await
        {
            if let Some(inst) = lock.take() {
                let _ = tokio::time::timeout(
                    std::time::Duration::from_millis(500),
                    inst.token_manager
                        .graceful_shutdown(std::time::Duration::from_millis(400)),
                )
                .await;
                inst.axum_server.set_running(false).await;
                inst.axum_server.stop();
            }
        }

        // 4. 给予底层套接字彻底注销的微小缓冲，然后干净退出进程
        tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        // `process::exit` 会绕过 Tauri 事件循环，签名缓存必须在退出前主动 flush。
        crate::proxy::signature_cache::flush_on_exit();
        std::process::exit(0);
    });
    Ok(())
}

#[cfg(test)]
mod agy_account_sync_tests {
    use crate::models::{Account, TokenData};
    use crate::modules::account::find_agy_account;

    fn account(id: &str, refresh_token: &str) -> Account {
        Account::new(
            id.into(),
            format!("{id}@example.test"),
            TokenData::new(
                "access-token".into(),
                refresh_token.into(),
                3600,
                None,
                None,
                None,
                false,
                None,
            ),
        )
    }

    #[test]
    fn selects_keyring_account_instead_of_first_managed_account() {
        let selected = find_agy_account(
            vec![
                account("old", "old-token"),
                account("active", "active-token"),
            ],
            "active-token",
        )
        .unwrap();
        assert_eq!(selected.id, "active");
    }

    #[test]
    fn rejects_unknown_or_empty_credentials_without_selecting_another_account() {
        let error =
            find_agy_account(vec![account("old", "old-token")], "unknown-token").unwrap_err();
        assert!(!error.contains("unknown-token"));
        assert!(find_agy_account(vec![account("empty", "")], "").is_err());
    }
}

#[cfg(test)]
mod label_validation_tests {
    use super::normalize_and_validate_account_label;

    #[test]
    fn empty_or_whitespace_clears_label() {
        assert_eq!(normalize_and_validate_account_label("").unwrap(), None);
        assert_eq!(
            normalize_and_validate_account_label(" ,  ， ").unwrap(),
            None
        );
    }

    #[test]
    fn allows_multiple_tags_exceeding_15_total_chars() {
        let raw = "主力账号,备用高配,Claude专用,测试环境";
        assert!(raw.chars().count() > 15);
        assert_eq!(
            normalize_and_validate_account_label(raw).unwrap(),
            Some("主力账号,备用高配,Claude专用,测试环境".to_string())
        );
    }

    #[test]
    fn handles_fullwidth_commas_and_case_insensitive_dedup() {
        assert_eq!(
            normalize_and_validate_account_label("Pro，pro, Backup , ").unwrap(),
            Some("Pro,Backup".to_string())
        );
    }

    #[test]
    fn rejects_single_tag_over_15_chars_and_over_8_tags() {
        assert!(normalize_and_validate_account_label("1234567890123456").is_err());
        assert!(normalize_and_validate_account_label("t1,t2,t3,t4,t5,t6,t7,t8,t9").is_err());
    }
}
