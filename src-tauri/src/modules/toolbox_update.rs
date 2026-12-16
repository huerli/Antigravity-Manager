use serde_json::Value;
use std::{
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
};
use tauri::{async_runtime::spawn_blocking, AppHandle, Emitter, Manager, State};
use toolbox_updater::{InstallOutcome, UpdaterConfig};

pub const CONFIG: UpdaterConfig = UpdaterConfig {
    slug: "antigravity-tools",
    asset_prefix: "antigravity-tools",
    release_api: "https://64.81.112.231:9443/antigravity-tools/latest.json",
    release_root: "https://64.81.112.231:9443/antigravity-tools/releases",
    repo_releases_url: "https://64.81.112.231:9443/antigravity-tools/",
    windows_ext: "msi",
    linux_ext: "deb",
    macos_ext: "dmg",
};

#[derive(Default)]
pub struct UpdateTransfer(AtomicU64);

impl UpdateTransfer {
    pub fn cancel(&self) {
        self.0.fetch_add(1, Ordering::Relaxed);
    }

    fn ticket(&self) -> u64 {
        self.0.load(Ordering::Relaxed)
    }
}

pub async fn check_for_version(current_version: String) -> Result<Value, String> {
    spawn_blocking(move || toolbox_updater::check_update(&CONFIG, &current_version, &|| Ok(())))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub fn toolbox_cancel_update(state: State<'_, UpdateTransfer>) {
    state.cancel();
}

#[tauri::command]
pub async fn toolbox_check_update(app: AppHandle) -> Result<Value, String> {
    let version = app.package_info().version.to_string();
    check_for_version(version).await
}

#[tauri::command]
pub async fn toolbox_download_update(app: AppHandle, version: String) -> Result<Value, String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("updates");
    let ticket = app.state::<UpdateTransfer>().ticket();
    spawn_blocking(move || {
        let state = app.state::<UpdateTransfer>();
        let check = || {
            if state.ticket() == ticket {
                Ok(())
            } else {
                Err("已取消下载".to_string())
            }
        };
        toolbox_updater::download_update(&CONFIG, &root, &version, &check, &|progress| {
            let _ = app.emit("update-progress", progress);
        })
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn toolbox_install_update(
    app: AppHandle,
    version: String,
    installer_path: String,
) -> Result<(), String> {
    let root = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("updates");
    let outcome = spawn_blocking(move || {
        let installer = Path::new(&installer_path);
        toolbox_updater::verify_and_launch_update(&CONFIG, &root, &version, installer)
    })
    .await
    .map_err(|e| e.to_string())??;

    #[cfg(target_os = "linux")]
    crate::linux_display_guard::mark_user_initiated_exit();

    match outcome {
        InstallOutcome::RestartApp => app.request_restart(),
        InstallOutcome::ExitApp => app.exit(0),
    }
    Ok(())
}
