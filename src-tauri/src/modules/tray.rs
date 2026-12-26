use crate::models::quota::{ModelQuota, QuotaData, QuotaGroup};
use crate::modules;
#[cfg(not(target_os = "android"))]
use tauri::{
    image::Image,
    menu::{CheckMenuItem, MenuItem, PredefinedMenuItem},
    tray::{MouseButtonState, TrayIconBuilder, TrayIconEvent},
    Emitter, Listener, Manager,
};
#[cfg(all(not(target_os = "android"), not(target_os = "macos")))]
use tauri::{menu::Menu, tray::MouseButton};

#[cfg(not(target_os = "android"))]
fn show_console(app: &tauri::AppHandle) {
    // Windows must return from the tray callback before rebuilding a destroyed WebView (#3993).
    #[cfg(target_os = "windows")]
    {
        let handle = app.clone();
        modules::lightweight::defer_on_main_thread(app, move || {
            let _ = modules::lightweight::exit_lightweight_mode(&handle);
        });
    }
    #[cfg(not(target_os = "windows"))]
    let _ = modules::lightweight::exit_lightweight_mode(app);
}

#[derive(Default)]
struct KeyModelQuotas {
    claude: Option<i32>,
    gemini_pro: Option<i32>,
    gemini_flash: Option<i32>,
    gemini_image: Option<i32>,
}

/// 从单个配额组提取有效剩余百分比 (0-100)：优先考虑周配额熔断与 5H/周配额短板
fn effective_group_quota_percentage(group: &QuotaGroup, now_ts: i64) -> Option<i32> {
    let mut min_5h: Option<f64> = None;
    let mut min_weekly: Option<f64> = None;

    for b in &group.buckets {
        if b.is_expired(now_ts) {
            continue;
        }
        let win = format!("{} {}", b.window, b.bucket_id).to_lowercase();
        let frac = b.remaining_fraction.clamp(0.0, 1.0);
        if win.contains("week") || win.contains("7d") {
            min_weekly = Some(min_weekly.map_or(frac, |cur| cur.min(frac)));
        } else if win.contains("5h") || win.contains("hour") {
            min_5h = Some(min_5h.map_or(frac, |cur| cur.min(frac)));
        }
    }

    if let Some(w) = min_weekly {
        if w <= 0.015 {
            return Some(0);
        }
    }

    match (min_5h, min_weekly) {
        (Some(h), Some(w)) => Some((h.min(w) * 100.0).round() as i32),
        (Some(h), None) => Some((h * 100.0).round() as i32),
        (None, Some(w)) => Some((w * 100.0).round() as i32),
        (None, None) => None,
    }
}

/// 综合双窗口 `quota_groups` 与模型列表提取托盘/状态栏核心配额 (Fixes #4048)
fn extract_key_quotas_from_data(quota: &QuotaData) -> KeyModelQuotas {
    let mut key = extract_key_model_quotas(&quota.models);
    let Some(ref groups) = quota.quota_groups else {
        return key;
    };
    if groups.is_empty() {
        return key;
    }

    let now_ts = chrono::Utc::now().timestamp();
    let has_claude_or_gpt = quota.models.is_empty()
        || quota.models.iter().any(|m| {
            let n = m.name.trim().to_lowercase();
            n.starts_with("claude") || n.starts_with("gpt")
        });
    let known_codenames: Vec<String> = quota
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
        .collect();

    let mut group_claude: Option<i32> = None;
    let mut group_gemini: Option<i32> = None;

    for group in groups {
        if group.dedicated_g4_codename(&known_codenames).is_some() {
            continue;
        }
        if group.is_third_party() {
            if has_claude_or_gpt && group_claude.is_none() {
                group_claude = effective_group_quota_percentage(group, now_ts);
            }
        } else if group_gemini.is_none() {
            group_gemini = effective_group_quota_percentage(group, now_ts);
        }
    }

    if let Some(c) = group_claude {
        key.claude = Some(c);
    }
    if let Some(g) = group_gemini {
        key.gemini_pro = Some(g);
    }
    key
}

/// 智能提取核心模型的剩余配额百分比（首选精准旗舰型号，未匹配时回退通配分类）
fn extract_key_model_quotas(models: &[ModelQuota]) -> KeyModelQuotas {
    let mut claude: Option<i32> = None;
    let mut gemini_pro: Option<i32> = None;
    let mut gemini_flash: Option<i32> = None;
    let mut gemini_image: Option<i32> = None;

    // 1. 首选匹配当前主力核心型号（含 Claude 5.5 与 Gemini 4 Neon/Carbon/Hydrogen/Orchestrator）
    for m in models {
        let name = m.name.trim().to_lowercase();
        if name.contains("-disabled") || name.ends_with("_disabled") {
            continue;
        }
        if claude.is_none()
            && (name == "claude-opus-5-5-high"
                || name == "claude-sonnet-5-5-high"
                || name == "claude-opus-5-5"
                || name == "claude-sonnet-5-5"
                || name == "claude-sonnet-4-6"
                || name == "claude-opus-4-6-thinking"
                || name == "claude-sonnet-4-5")
        {
            claude = Some(m.percentage);
        }
        if gemini_pro.is_none()
            && (name == "gemini-4-neon-high"
                || name == "gemini-4-neon"
                || name == "gemini-4-carbon-high"
                || name == "gemini-4-carbon"
                || name == "gemini-4-hydrogen-high"
                || name == "gemini-4-hydrogen"
                || name.starts_with("gemini-pro-orchestrator")
                || name == "gemini-pro-agent"
                || name == "gemini-3.1-pro-high"
                || name == "gemini-3-pro-high"
                || name == "gemini-3.1-pro")
        {
            gemini_pro = Some(m.percentage);
        }
        if gemini_flash.is_none()
            && (name == "gemini-3.8-flash-high"
                || name == "gemini-3.8-flash"
                || name == "gemini-3-flash-agent"
                || name == "gemini-3-flash"
                || name == "gemini-3.5-flash")
        {
            gemini_flash = Some(m.percentage);
        }
        if gemini_image.is_none()
            && (name == "gemini-3.1-flash-image" || name == "gemini-3-pro-image")
        {
            gemini_image = Some(m.percentage);
        }
    }

    // 2. 类别通配回退匹配（应对未来模型版本迭代）
    for m in models {
        let name = m.name.trim().to_lowercase();
        if name.contains("-disabled") || name.ends_with("_disabled") {
            continue;
        }
        let is_gemini = name.starts_with("gemini-");
        let is_image = (is_gemini && name.contains("image"))
            || name.starts_with("image")
            || name.starts_with("imagen");

        if gemini_image.is_none() && is_image {
            gemini_image = Some(m.percentage);
        } else if is_gemini && name.contains("flash") {
            if gemini_flash.is_none() {
                gemini_flash = Some(m.percentage);
            }
        } else if is_gemini
            && (name.contains("pro")
                || name.starts_with("gemini-4")
                || crate::proxy::common::model_mapping::extract_gemini4_codename(&name).is_some())
        {
            if gemini_pro.is_none() {
                gemini_pro = Some(m.percentage);
            }
        } else if claude.is_none()
            && (name.contains("claude")
                || name.contains("sonnet")
                || name.contains("opus")
                || name.contains("haiku"))
        {
            claude = Some(m.percentage);
        }
    }

    KeyModelQuotas {
        claude,
        gemini_pro,
        gemini_flash,
        gemini_image,
    }
}

pub fn create_tray(app: &tauri::AppHandle) -> tauri::Result<()> {
    #[cfg(target_os = "android")]
    {
        let _ = app;
        return Ok(());
    }

    #[cfg(not(target_os = "android"))]
    {
        // 1. Load config to get language settings
        #[cfg(not(target_os = "macos"))]
        let config = modules::load_app_config().unwrap_or_default();
        #[cfg(not(target_os = "macos"))]
        let texts = modules::i18n::get_tray_texts(&config.language);

        // 2. Load icon (macOS uses Template Image `tray-icon.png`, Windows/Linux uses full-color `icon.png`)
        #[cfg(target_os = "macos")]
        let icon_bytes: &[u8] = include_bytes!("../../icons/tray-icon.png");
        #[cfg(not(target_os = "macos"))]
        let icon_bytes: &[u8] = include_bytes!("../../icons/icon.png");

        let img = image::load_from_memory(icon_bytes)
            .map_err(|e| {
                tauri::Error::Io(std::io::Error::new(
                    std::io::ErrorKind::Other,
                    e.to_string(),
                ))
            })?
            .to_rgba8();
        let (width, height) = img.dimensions();
        let icon = Image::new_owned(img.into_raw(), width, height);

        // 3. Define streamlined secondary menu items
        #[cfg(not(target_os = "macos"))]
        let menu = {
            let loading_text = format!("{}: ...", texts.current);
            let info_user =
                MenuItem::with_id(app, "info_user", &loading_text, false, None::<&str>)?;

            let switch_next =
                MenuItem::with_id(app, "switch_next", &texts.switch_next, true, None::<&str>)?;
            let refresh_curr = MenuItem::with_id(
                app,
                "refresh_curr",
                &texts.refresh_current,
                true,
                None::<&str>,
            )?;

            let show_i = MenuItem::with_id(app, "show", &texts.show_window, true, None::<&str>)?;
            let lightweight_i = CheckMenuItem::with_id(
                app,
                "toggle_lightweight",
                &texts.lightweight_mode,
                true,
                config.lightweight_mode,
                None::<&str>,
            )?;
            let quit_i = MenuItem::with_id(app, "quit", &texts.quit, true, None::<&str>)?;

            let sep1 = PredefinedMenuItem::separator(app)?;
            let sep2 = PredefinedMenuItem::separator(app)?;
            let sep3 = PredefinedMenuItem::separator(app)?;

            Menu::with_items(
                app,
                &[
                    &info_user,
                    &sep1,
                    &switch_next,
                    &refresh_curr,
                    &sep2,
                    &show_i,
                    &lightweight_i,
                    &sep3,
                    &quit_i,
                ],
            )?
        };

        // 4. Build tray icon
        #[cfg(target_os = "macos")]
        let builder = TrayIconBuilder::with_id("main")
            .icon(icon)
            .tooltip("Antigravity Manager")
            .icon_as_template(true);

        #[cfg(not(target_os = "macos"))]
        let builder = TrayIconBuilder::with_id("main")
            .menu(&menu)
            .icon(icon)
            .tooltip("Antigravity Manager")
            .icon_as_template(false)
            .show_menu_on_left_click(false);

        let _ = builder
            .on_tray_icon_event(|tray, event| match event {
                TrayIconEvent::Click {
                    #[cfg(not(target_os = "macos"))]
                    button,
                    #[cfg(target_os = "macos")]
                        button: _,
                    button_state,
                    ..
                } => {
                    #[cfg(target_os = "macos")]
                    let should_handle = button_state == MouseButtonState::Up;
                    #[cfg(not(target_os = "macos"))]
                    let should_handle =
                        button == MouseButton::Left && button_state == MouseButtonState::Up;

                    if should_handle {
                        show_console(tray.app_handle());
                    }
                }
                _ => {}
            })
            .on_menu_event(move |app, event| {
                let app_handle = app.clone();
                match event.id().as_ref() {
                    "show" => show_console(&app_handle),
                    "toggle_lightweight" => {
                        tauri::async_runtime::spawn(async move {
                            match modules::config::update_app_config(|config| {
                                config.lightweight_mode = !config.lightweight_mode;
                            }) {
                                Ok(config) => {
                                    modules::logger::log_info(&format!(
                                        "Lightweight mode toggled to {}",
                                        config.lightweight_mode
                                    ));
                                    let _ = app_handle.emit("config://updated", ());
                                }
                                Err(e) => {
                                    modules::logger::log_error(&format!(
                                        "Failed to toggle lightweight mode: {}",
                                        e
                                    ));
                                }
                            }
                        });
                    }
                    "quit" => {
                        #[cfg(target_os = "linux")]
                        crate::linux_display_guard::mark_user_initiated_exit();

                        let app_handle = app.clone();
                        tauri::async_runtime::spawn(async move {
                            tracing::info!("[Tray] 退出网关触发，开始全面清理服务与端口...");
                            crate::agy::shutdown().await;

                            let state =
                                app_handle.state::<crate::commands::proxy::ProxyServiceState>();
                            let cf_state = app_handle
                                .state::<crate::commands::cloudflared::CloudflaredState>();

                            // 1. 终止 cloudflared 隧道子进程
                            let _ = tokio::time::timeout(
                                std::time::Duration::from_millis(500),
                                cf_state.stop(),
                            )
                            .await;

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
                                        inst.token_manager.graceful_shutdown(
                                            std::time::Duration::from_millis(400),
                                        ),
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
                    }
                    "refresh_curr" => {
                        tauri::async_runtime::spawn(async move {
                            if let Ok(Some(account_id)) = modules::get_current_account_id() {
                                let _ = app_handle.emit("tray://refresh-current", ());
                                if let Ok(mut account) = modules::load_account(&account_id) {
                                    match modules::account::fetch_quota_with_retry(&mut account)
                                        .await
                                    {
                                        Ok(quota) => {
                                            let _ =
                                                modules::update_account_quota(&account.id, quota);
                                            update_tray_menus(&app_handle);
                                        }
                                        Err(e) => {
                                            modules::logger::log_error(&format!(
                                                "Tray refresh failed: {}",
                                                e
                                            ));
                                        }
                                    }
                                }
                            }
                        });
                    }
                    "switch_next" => {
                        tauri::async_runtime::spawn(async move {
                            if let Ok(accounts) = modules::list_accounts() {
                                if accounts.is_empty() {
                                    return;
                                }

                                // 托盘「切换下一个」同样必须跳过封禁/禁用/验证中的账号，
                                // 否则会把官方客户端切到一个确定不可用的账号上。
                                let candidates: Vec<_> = accounts
                                    .iter()
                                    .filter(|a| {
                                        !a.disabled
                                            && !a.proxy_disabled
                                            && !a.banned
                                            && !a.validation_blocked
                                            && !a.quota.as_ref().map_or(false, |q| q.is_forbidden)
                                    })
                                    .collect();
                                if candidates.is_empty() {
                                    return;
                                }

                                let current_id = modules::get_current_account_id().unwrap_or(None);
                                let next_account = if let Some(curr) = current_id {
                                    match candidates.iter().position(|a| a.id == curr) {
                                        Some(idx) => &candidates[(idx + 1) % candidates.len()],
                                        None => &candidates[0],
                                    }
                                } else {
                                    &candidates[0]
                                };

                                let integration = crate::modules::integration::DesktopIntegration {
                                    app_handle: app_handle.clone(),
                                };
                                if let Ok(_) =
                                    modules::switch_account(&next_account.id, None, &integration)
                                        .await
                                {
                                    let _ = app_handle
                                        .emit("tray://account-switched", next_account.id.clone());
                                    update_tray_menus(&app_handle);
                                }
                            }
                        });
                    }
                    _ => {}
                }
            })
            .build(app)?;

        // Update status once on initialization
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            update_tray_menus(&handle);
        });

        // Listen for config update events
        let handle = app.clone();
        app.listen("config://updated", move |_event| {
            modules::logger::log_info("Configuration updated, refreshing tray menu");
            update_tray_menus(&handle);
        });

        Ok(())
    }
}

/// Helper function to update tray menu
pub fn update_tray_menus(app: &tauri::AppHandle) {
    #[cfg(target_os = "android")]
    {
        let _ = app;
    }

    #[cfg(not(target_os = "android"))]
    {
        #[cfg(target_os = "linux")]
        if crate::linux_display_guard::is_display_disconnected() {
            return;
        }

        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            // Read config to get language
            let config = modules::load_app_config().unwrap_or_default();
            let texts = modules::i18n::get_tray_texts(&config.language);

            let loaded_account = modules::get_current_account_id()
                .unwrap_or(None)
                .map(|id| modules::load_account(&id));

            let mut menu_lines = Vec::new();
            let mut user_text = format!("{}: {}", texts.current, texts.no_account);
            let mut tooltip_text = format!(
                "Antigravity Manager\n{}: {}",
                texts.current, texts.no_account
            );
            #[allow(unused_mut)]
            let mut macos_title: Option<String> = None;

            if let Some(account_result) = loaded_account {
                if let Ok(account) = account_result {
                    user_text = format!("{}: {}", texts.current, account.email);

                    let email_display = if account.email.chars().count() > 28 {
                        let truncated: String = account.email.chars().take(25).collect();
                        format!("{}...", truncated)
                    } else {
                        account.email.clone()
                    };

                    if let Some(q) = account.quota {
                        if q.is_forbidden {
                            let forbidden_msg = format!("🚫 {}", texts.forbidden);
                            menu_lines.push(forbidden_msg.clone());
                            tooltip_text = format!(
                                "Antigravity Manager ({})\n{}",
                                email_display, forbidden_msg
                            );
                            macos_title = Some("🚫".to_string());
                        } else {
                            let key_quotas = extract_key_quotas_from_data(&q);
                            let gemini_headline = key_quotas.gemini_pro.or(key_quotas.gemini_flash);

                            if let Some(c) = key_quotas.claude {
                                menu_lines.push(format!("Claude: {}%", c));
                            }
                            if let Some(gp) = key_quotas.gemini_pro {
                                menu_lines.push(format!("Gemini Pro: {}%", gp));
                            }
                            if let Some(gi) = key_quotas.gemini_image {
                                menu_lines.push(format!("Gemini Image: {}%", gi));
                            }
                            if let Some(gf) = key_quotas.gemini_flash {
                                menu_lines.push(format!("Gemini Flash: {}%", gf));
                            }

                            if menu_lines.is_empty() {
                                menu_lines.push(texts.unknown_quota.clone());
                            }

                            // Formulate concise tooltip (strictly within Windows 128-char limit)
                            let mut tooltip_parts = Vec::new();
                            if let Some(c) = key_quotas.claude {
                                tooltip_parts.push(format!("Claude: {}%", c));
                            }
                            if let Some(g) = gemini_headline {
                                tooltip_parts.push(format!("Gemini: {}%", g));
                            }
                            if let Some(gi) = key_quotas.gemini_image {
                                tooltip_parts.push(format!("Image: {}%", gi));
                            }

                            let quota_summary = if tooltip_parts.is_empty() {
                                texts.unknown_quota.clone()
                            } else {
                                tooltip_parts.join(" | ")
                            };

                            tooltip_text = format!(
                                "Antigravity Manager ({})\n{}",
                                email_display, quota_summary
                            );

                            // macOS menu bar title (concise for status bar space)
                            macos_title = match (key_quotas.claude, gemini_headline) {
                                (Some(c), Some(g)) => Some(format!("C:{}% G:{}%", c, g)),
                                (Some(c), None) => Some(format!("C:{}%", c)),
                                (None, Some(g)) => Some(format!("G:{}%", g)),
                                _ => None,
                            };
                        }
                    } else {
                        menu_lines.push(texts.unknown_quota.clone());
                        tooltip_text = format!(
                            "Antigravity Manager ({})\n{}",
                            email_display, texts.unknown_quota
                        );
                    }
                } else {
                    user_text = format!("{}: Error", texts.current);
                    menu_lines.push(format!("{}: --", texts.quota));
                    tooltip_text = format!("Antigravity Manager\n{}: Error", texts.current);
                }
            } else {
                menu_lines.push(texts.unknown_quota.clone());
            };

            // [Fix #3757] 统一将所有 GTK/AppKit 系统托盘和菜单项创建调度到操作系统原生主线程执行
            // 彻底杜绝在 Linux Tokio 工作线程上跨线程直接调用 GTK 导致并发死锁或断言崩溃 _exit(1)
            let app_handle_for_main = app_clone.clone();
            let _ = app_clone.run_on_main_thread(move || {
                #[cfg(target_os = "linux")]
                if crate::linux_display_guard::is_display_disconnected() {
                    return;
                }

                // Always update tray tooltip and macOS title (regardless of menu rebuild status)
                if let Some(tray) = app_handle_for_main.tray_by_id("main") {
                    let _ = tray.set_tooltip(Some(tooltip_text));
                    #[cfg(target_os = "macos")]
                    let _ = tray.set_title(macos_title);
                }

                // Rebuild menu items (dynamic quotas + shortcuts) safely on the UI main thread
                let info_user = MenuItem::with_id(
                    &app_handle_for_main,
                    "info_user",
                    &user_text,
                    false,
                    None::<&str>,
                );

                let mut quota_items = Vec::new();
                for (i, line) in menu_lines.iter().enumerate() {
                    let item = MenuItem::with_id(
                        &app_handle_for_main,
                        format!("info_quota_{}", i),
                        line,
                        false,
                        None::<&str>,
                    );
                    if let Ok(item) = item {
                        quota_items.push(item);
                    }
                }

                let switch_next = MenuItem::with_id(
                    &app_handle_for_main,
                    "switch_next",
                    &texts.switch_next,
                    true,
                    None::<&str>,
                );
                let refresh_curr = MenuItem::with_id(
                    &app_handle_for_main,
                    "refresh_curr",
                    &texts.refresh_current,
                    true,
                    None::<&str>,
                );

                let show_i = MenuItem::with_id(
                    &app_handle_for_main,
                    "show",
                    &texts.show_window,
                    true,
                    None::<&str>,
                );
                let lightweight_i = CheckMenuItem::with_id(
                    &app_handle_for_main,
                    "toggle_lightweight",
                    &texts.lightweight_mode,
                    true,
                    config.lightweight_mode,
                    None::<&str>,
                );
                let quit_i = MenuItem::with_id(
                    &app_handle_for_main,
                    "quit",
                    &texts.quit,
                    true,
                    None::<&str>,
                );

                if let (Ok(i_u), Ok(s_n), Ok(r_c), Ok(s), Ok(l), Ok(q)) = (
                    info_user,
                    switch_next,
                    refresh_curr,
                    show_i,
                    lightweight_i,
                    quit_i,
                ) {
                    let sep1 = PredefinedMenuItem::separator(&app_handle_for_main).ok();
                    let sep2 = PredefinedMenuItem::separator(&app_handle_for_main).ok();
                    let sep3 = PredefinedMenuItem::separator(&app_handle_for_main).ok();

                    let mut items: Vec<&dyn tauri::menu::IsMenuItem<tauri::Wry>> = vec![&i_u];
                    for item in &quota_items {
                        items.push(item);
                    }

                    if let Some(ref s1) = sep1 {
                        items.push(s1);
                    }
                    items.push(&s_n);
                    items.push(&r_c);
                    if let Some(ref s2) = sep2 {
                        items.push(s2);
                    }
                    items.push(&s);
                    items.push(&l);
                    if let Some(ref s3) = sep3 {
                        items.push(s3);
                    }
                    items.push(&q);

                    #[cfg(not(target_os = "macos"))]
                    if let Ok(menu) = Menu::with_items(&app_handle_for_main, &items) {
                        if let Some(tray) = app_handle_for_main.tray_by_id("main") {
                            let _ = tray.set_menu(Some(menu));
                        }
                    }
                }
            });
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::quota::QuotaBucket;

    fn mk_model(name: &str, pct: i32) -> ModelQuota {
        ModelQuota {
            name: name.to_string(),
            percentage: pct,
            reset_time: String::new(),
            display_name: None,
            supports_images: None,
            supports_thinking: None,
            thinking_budget: None,
            recommended: None,
            max_tokens: None,
            max_output_tokens: None,
            model: None,
            supported_mime_types: None,
        }
    }

    #[test]
    fn tray_extract_key_quotas_supports_g4_models_and_quota_groups() {
        let now = chrono::Utc::now().timestamp();
        let future_reset = chrono::DateTime::from_timestamp(now + 7200, 0)
            .unwrap()
            .to_rfc3339();

        // 1. Models without "pro" in name (Gemini 4 Neon/Hydrogen + Claude 5.5)
        let mut q = QuotaData::new();
        q.models = vec![
            mk_model("gemini-4-neon-high", 82),
            mk_model("claude-opus-5-5-high", 31),
        ];
        let key = extract_key_quotas_from_data(&q);
        assert_eq!(key.claude, Some(31));
        assert_eq!(key.gemini_pro, Some(82));

        // 2. With quota_groups: 3p-weekly exhausted overrides 5h, general Gemini Models overrides dedicated Argon 0%
        q.quota_groups = Some(vec![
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
                display_name: "Gemini Models".to_string(),
                description: None,
                buckets: vec![
                    QuotaBucket {
                        bucket_id: "gemini-5h".to_string(),
                        window: "5h".to_string(),
                        remaining_fraction: 0.90,
                        reset_time: future_reset.clone(),
                        observed_at: None,
                        cycle_tokens: None,
                        display_name: None,
                        description: None,
                    },
                    QuotaBucket {
                        bucket_id: "gemini-weekly".to_string(),
                        window: "weekly".to_string(),
                        remaining_fraction: 0.74,
                        reset_time: future_reset.clone(),
                        observed_at: None,
                        cycle_tokens: None,
                        display_name: None,
                        description: None,
                    },
                ],
            },
            QuotaGroup {
                display_name: "Third Party".to_string(),
                description: None,
                buckets: vec![
                    QuotaBucket {
                        bucket_id: "3p-5h".to_string(),
                        window: "5h".to_string(),
                        remaining_fraction: 0.60,
                        reset_time: future_reset.clone(),
                        observed_at: None,
                        cycle_tokens: None,
                        display_name: None,
                        description: None,
                    },
                    QuotaBucket {
                        bucket_id: "3p-weekly".to_string(),
                        window: "weekly".to_string(),
                        remaining_fraction: 0.0,
                        reset_time: future_reset,
                        observed_at: None,
                        cycle_tokens: None,
                        display_name: None,
                        description: None,
                    },
                ],
            },
        ]);
        let key_with_groups = extract_key_quotas_from_data(&q);
        assert_eq!(key_with_groups.gemini_pro, Some(74));
        assert_eq!(key_with_groups.claude, Some(0));
    }
}
