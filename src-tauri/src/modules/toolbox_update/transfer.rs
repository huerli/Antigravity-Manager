use serde_json::Value;
use std::{
    fs, io,
    path::Path,
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
};
use toolbox_updater::{asset_names, current_variant, parse_version, UpdaterConfig};

#[derive(Default)]
pub struct UpdateTransfer {
    generation: AtomicU64,
    active: Mutex<()>,
}

impl UpdateTransfer {
    pub fn cancel(&self) {
        self.generation.fetch_add(1, Ordering::Relaxed);
    }

    pub(super) fn ticket(&self) -> u64 {
        self.generation.load(Ordering::Relaxed)
    }

    pub(super) fn download(
        &self,
        config: &UpdaterConfig,
        root: &Path,
        version: &str,
        ticket: u64,
        on_progress: &dyn Fn(Value),
    ) -> Result<Value, String> {
        // Keep retries out until cleanup finishes, even after the updater releases its lock.
        let _active = self
            .active
            .try_lock()
            .map_err(|_| "正在下载其他版本，请稍候")?;
        let check = || {
            if self.ticket() == ticket {
                Ok(())
            } else {
                Err("已取消下载".to_string())
            }
        };
        check()?;
        let result = toolbox_updater::download_update(config, root, version, &check, on_progress);
        if result.is_err() {
            // Only the intermediate merge is disposable. The updater resumes from the chunks.
            let version = parse_version(version)?.to_string();
            let variant = current_variant(config, &version)?;
            let (installer, _, _) = asset_names(&variant);
            let partial = root
                .join(version)
                .join(format!("{}-{}", variant.target, variant.arch))
                .join(format!("{installer}.merging"));
            if let Err(err) = fs::remove_file(partial) {
                if err.kind() != io::ErrorKind::NotFound {
                    tracing::warn!("Failed to clean up interrupted update merge: {err}");
                }
            }
        }
        result
    }
}
