use futures::StreamExt;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::sync::Mutex;
use tokio::fs;

use crate::proxy::config::DebugLoggingConfig;

const DEBUG_STREAM_HEAD_BYTES: usize = 256 * 1024;
const DEBUG_STREAM_TAIL_BYTES: usize = 256 * 1024;
const RETENTION_WRITE_INTERVAL: u64 = 50;
const RETENTION_TIME_INTERVAL_SECS: i64 = 300;
const DEBUG_MANIFEST_DIRNAME: &str = "debug_manifests";

static RETENTION_WRITE_COUNTER: AtomicU64 = AtomicU64::new(0);
static RETENTION_LAST_RUN_EPOCH: AtomicI64 = AtomicI64::new(0);
static RETENTION_RUNNING: AtomicBool = AtomicBool::new(false);
static MANIFEST_LOCK: Mutex<()> = Mutex::new(());

struct BoundedStreamCapture {
    head: Vec<u8>,
    tail: Vec<u8>,
    total_bytes: usize,
}

impl BoundedStreamCapture {
    fn new() -> Self {
        Self {
            head: Vec::with_capacity(DEBUG_STREAM_HEAD_BYTES),
            tail: Vec::with_capacity(DEBUG_STREAM_TAIL_BYTES),
            total_bytes: 0,
        }
    }

    fn push(&mut self, bytes: &[u8]) {
        self.total_bytes = self.total_bytes.saturating_add(bytes.len());
        let head_len = (DEBUG_STREAM_HEAD_BYTES - self.head.len()).min(bytes.len());
        self.head.extend_from_slice(&bytes[..head_len]);
        let remaining = &bytes[head_len..];
        if remaining.len() >= DEBUG_STREAM_TAIL_BYTES {
            self.tail.clear();
            self.tail
                .extend_from_slice(&remaining[remaining.len() - DEBUG_STREAM_TAIL_BYTES..]);
        } else if !remaining.is_empty() {
            let overflow = self
                .tail
                .len()
                .saturating_add(remaining.len())
                .saturating_sub(DEBUG_STREAM_TAIL_BYTES);
            if overflow > 0 {
                self.tail.drain(..overflow);
            }
            self.tail.extend_from_slice(remaining);
        }
    }

    fn truncated(&self) -> bool {
        self.total_bytes > self.head.len() + self.tail.len()
    }

    fn bounded_bytes(&self) -> Vec<u8> {
        let marker = b"\n...[debug stream truncated]...\n";
        let mut bytes = Vec::with_capacity(
            self.head.len() + self.tail.len() + usize::from(self.truncated()) * marker.len(),
        );
        bytes.extend_from_slice(&self.head);
        if self.truncated() {
            bytes.extend_from_slice(marker);
        }
        bytes.extend_from_slice(&self.tail);
        bytes
    }
}

fn sanitize_trace_id_for_filename(raw: &str) -> String {
    let sanitized: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .take(96)
        .collect();
    let trimmed = sanitized.trim_matches('_');
    if trimmed.is_empty() {
        "unknown".to_string()
    } else {
        sanitized
    }
}

fn build_filename(prefix: &str, trace_id: Option<&str>) -> String {
    let ts = chrono::Utc::now().format("%Y%m%d_%H%M%S%.3f");
    let tid = trace_id
        .map(sanitize_trace_id_for_filename)
        .unwrap_or_else(|| "unknown".to_string());
    format!("{}_{}_{}.json", ts, tid, prefix)
}

fn resolve_output_dir(cfg: &DebugLoggingConfig) -> Option<PathBuf> {
    // An empty path joins filenames relative to the process working directory,
    // but usage cannot enumerate it. Match the cleared Settings field (#4303).
    // Preserve non-empty paths verbatim (do not trim whitespace) so distinct
    // sibling directories like "saved" and "saved " never alias.
    if let Some(dir) = cfg.output_dir.as_ref().filter(|dir| !dir.is_empty()) {
        return Some(PathBuf::from(dir));
    }
    if let Ok(data_dir) = crate::modules::account::get_data_dir() {
        return Some(data_dir.join("debug_logs"));
    }
    None
}

fn resolve_exchange_output_dir(cfg: &DebugLoggingConfig) -> Option<PathBuf> {
    resolve_output_dir(cfg).map(|dir| dir.join("debug_exchanges"))
}

#[derive(Debug, Default, serde::Serialize)]
pub struct DebugFileUsage {
    pub file_count: u64,
    pub total_bytes: u64,
    pub managed_file_count: u64,
    pub managed_bytes: u64,
    pub resolved_dir: String,
}

#[derive(Debug, Default, serde::Serialize)]
pub struct DebugCleanupResult {
    pub deleted_files: u64,
    pub freed_bytes: u64,
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
struct ManagedDebugRecord {
    rel_path: String,
    size: u64,
    sha256: String,
}

struct DebugFileEntry {
    path: PathBuf,
    rel_path: String,
    size: u64,
    timestamp: chrono::NaiveDateTime,
}

fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    format!("{:x}", hasher.finalize())
}

fn relative_manifest_key(root: &Path, path: &Path) -> Option<String> {
    let rel = path.strip_prefix(root).ok()?;
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            std::path::Component::Normal(s) => parts.push(s.to_str()?.to_string()),
            _ => return None,
        }
    }
    if parts.is_empty() {
        None
    } else {
        Some(parts.join("/"))
    }
}

fn manifest_file_path(root: &Path) -> Option<PathBuf> {
    let data_dir = crate::modules::account::get_data_dir().ok()?;
    let key = sha256_hex(root.to_string_lossy().as_bytes());
    Some(
        data_dir
            .join(DEBUG_MANIFEST_DIRNAME)
            .join(format!("{key}.jsonl")),
    )
}

fn append_managed_record(root: &Path, record: &ManagedDebugRecord) {
    let Some(manifest_path) = manifest_file_path(root) else {
        return;
    };
    if let Some(parent) = manifest_path.parent() {
        if std::fs::create_dir_all(parent).is_err() {
            return;
        }
    }
    // A torn JSONL tail must not absorb the next valid capture (#4303).
    // Probe before locking: another writer may finish the line in between,
    // in which case a redundant separator is ignored by the line reader.
    let mut needs_separator = false;
    if let Ok(meta) = std::fs::symlink_metadata(&manifest_path) {
        if !meta.file_type().is_file() {
            return;
        }
        if meta.len() > 0 {
            use std::io::{Read, Seek, SeekFrom};
            let mut last = [0];
            if let Ok(mut file) = std::fs::File::open(&manifest_path) {
                if file.seek(SeekFrom::End(-1)).is_ok() && file.read_exact(&mut last).is_ok() {
                    needs_separator = last[0] != b'\n';
                }
            }
        }
    }
    use std::io::Write;
    if let Ok(mut line) = serde_json::to_string(record) {
        if needs_separator {
            line.insert(0, '\n');
        }
        line.push('\n');
        let Ok(_guard) = MANIFEST_LOCK.lock() else {
            return;
        };
        if let Ok(meta) = std::fs::symlink_metadata(&manifest_path) {
            if !meta.file_type().is_file() {
                return;
            }
        }
        let mut opts = std::fs::OpenOptions::new();
        opts.create(true).append(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        if let Ok(mut file) = opts.open(&manifest_path) {
            let _ = file.write_all(line.as_bytes());
        }
    }
}

fn load_managed_records(root: &Path) -> HashMap<String, ManagedDebugRecord> {
    let Some(manifest_path) = manifest_file_path(root) else {
        return HashMap::new();
    };
    let Ok(_guard) = MANIFEST_LOCK.lock() else {
        return HashMap::new();
    };
    let Ok(meta) = std::fs::symlink_metadata(&manifest_path) else {
        return HashMap::new();
    };
    if !meta.file_type().is_file() {
        return HashMap::new();
    }
    let Ok(content) = std::fs::read_to_string(&manifest_path) else {
        return HashMap::new();
    };
    let mut map = HashMap::new();
    for line in content.lines() {
        if let Ok(rec) = serde_json::from_str::<ManagedDebugRecord>(line) {
            map.insert(rec.rel_path.clone(), rec);
        }
    }
    map
}

fn prune_manifest_entries(root: &Path, removed_keys: &HashSet<String>) {
    if removed_keys.is_empty() {
        return;
    }
    let Some(manifest_path) = manifest_file_path(root) else {
        return;
    };
    let Ok(_guard) = MANIFEST_LOCK.lock() else {
        return;
    };
    let Ok(meta) = std::fs::symlink_metadata(&manifest_path) else {
        return;
    };
    if !meta.file_type().is_file() {
        return;
    }
    let Ok(content) = std::fs::read_to_string(&manifest_path) else {
        return;
    };
    let mut kept = Vec::new();
    for line in content.lines() {
        if let Ok(rec) = serde_json::from_str::<ManagedDebugRecord>(line) {
            if !removed_keys.contains(&rec.rel_path) {
                kept.push(line);
            }
        }
    }
    if kept.is_empty() {
        let _ = std::fs::remove_file(&manifest_path);
    } else {
        let mut out = kept.join("\n");
        out.push('\n');
        let _ = crate::utils::fs::write_atomic(&manifest_path, out.as_bytes());
    }
}

fn verify_managed_file(path: &Path, record: &ManagedDebugRecord) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if !meta.file_type().is_file() || meta.len() != record.size {
        return false;
    }
    let Ok(bytes) = std::fs::read(path) else {
        return false;
    };
    bytes.len() as u64 == record.size && sha256_hex(&bytes) == record.sha256
}

fn parse_debug_file_timestamp(name: &str, exchange: bool) -> Option<chrono::NaiveDateTime> {
    let (stamp, rest) = name.split_at_checked(19)?;
    let stem = rest
        .strip_prefix('_')
        .and_then(|s| s.strip_suffix(".json"))?;
    // A collision adds a compact UUID before .json. Keep the original trace
    // and kind checks for both legacy files and collision files.
    let stem = match stem.rsplit_once('.') {
        Some((base, suffix))
            if suffix.len() == 32 && suffix.bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            base
        }
        Some(_) => return None,
        None => stem,
    };
    let kinds: &[&str] = if exchange {
        &[
            "original_request",
            "v1internal_request",
            "normalized_interaction_ledger",
            "exchange_summary",
            "upstream_response",
            "converted_codex_response",
            "codex_websocket_raw_request",
            "codex_websocket_local_response",
            "codex_websocket_converted_response",
        ]
    } else {
        &[
            "original_request",
            "v1internal_request",
            "endpoint_fallback",
            "upstream_response_error",
        ]
    };
    let matched_kind = kinds.iter().any(|kind| {
        stem.strip_suffix(*kind)
            .and_then(|s| s.strip_suffix('_'))
            .is_some_and(|id| {
                !id.is_empty()
                    && id.len() <= 96
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            })
    });
    if !matched_kind {
        return None;
    }
    chrono::NaiveDateTime::parse_from_str(stamp, "%Y%m%d_%H%M%S%.3f").ok()
}

// Match build_filename and the known writers in each directory.

fn collect_debug_files(cfg: &DebugLoggingConfig) -> Result<(PathBuf, Vec<DebugFileEntry>), String> {
    let root = resolve_output_dir(cfg).ok_or("Debug directory unavailable")?;
    let mut entries = Vec::new();
    for (dir, exchange) in [(&root, false), (&root.join("debug_exchanges"), true)] {
        let metadata = match std::fs::symlink_metadata(dir) {
            Ok(meta) => meta,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break,
            Err(e) => return Err(e.to_string()),
        };
        if !metadata.is_dir() {
            if exchange {
                break;
            }
            return Err("Expected a regular debug directory".into());
        }
        for entry in std::fs::read_dir(dir).map_err(|e| e.to_string())? {
            let entry = entry.map_err(|e| e.to_string())?;
            let Some(timestamp) = entry
                .file_name()
                .to_str()
                .and_then(|s| parse_debug_file_timestamp(s, exchange))
            else {
                continue;
            };
            let path = entry.path();
            let Some(rel_path) = relative_manifest_key(&root, &path) else {
                continue;
            };
            // DirEntry::metadata does not follow symbolic links. A concurrent
            // cleanup may have removed the file since enumeration.
            match entry.metadata() {
                Ok(meta) if meta.is_file() => {
                    entries.push(DebugFileEntry {
                        path,
                        rel_path,
                        size: meta.len(),
                        timestamp,
                    });
                }
                Ok(_) => (),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => (),
                Err(e) => return Err(e.to_string()),
            }
        }
    }
    Ok((root, entries))
}

fn collect_managed_debug_files(
    cfg: &DebugLoggingConfig,
) -> Result<(PathBuf, Vec<(DebugFileEntry, ManagedDebugRecord)>), String> {
    let (root, candidates) = collect_debug_files(cfg)?;
    let records = load_managed_records(&root);
    if records.is_empty() {
        return Ok((root, Vec::new()));
    }
    let mut managed = Vec::new();
    for entry in candidates {
        if let Some(record) = records.get(&entry.rel_path) {
            if verify_managed_file(&entry.path, record) {
                managed.push((entry, record.clone()));
            }
        }
    }
    Ok((root, managed))
}

pub(crate) fn debug_file_usage(cfg: &DebugLoggingConfig) -> Result<DebugFileUsage, String> {
    let (root, candidates) = collect_debug_files(cfg)?;
    let records = load_managed_records(&root);
    let mut usage = DebugFileUsage {
        resolved_dir: root.to_string_lossy().into_owned(),
        ..Default::default()
    };
    for entry in candidates {
        usage.file_count += 1;
        usage.total_bytes = usage.total_bytes.saturating_add(entry.size);
        if let Some(record) = records.get(&entry.rel_path) {
            if verify_managed_file(&entry.path, record) {
                usage.managed_file_count += 1;
                usage.managed_bytes = usage.managed_bytes.saturating_add(entry.size);
            }
        }
    }
    Ok(usage)
}

pub(crate) fn clear_debug_files(
    cfg: &DebugLoggingConfig,
    expected_dir: &str,
) -> Result<DebugCleanupResult, String> {
    let root = resolve_output_dir(cfg).ok_or("Debug directory unavailable")?;
    let current_dir = root.to_string_lossy();
    if expected_dir.is_empty() || current_dir != expected_dir {
        return Err(
            "Debug directory changed since confirmation; please refresh and confirm again".into(),
        );
    }

    let (root, managed) = collect_managed_debug_files(cfg)?;
    let mut result = DebugCleanupResult::default();
    let mut removed_keys = HashSet::new();
    for (entry, record) in managed {
        if !verify_managed_file(&entry.path, &record) {
            continue;
        }
        match std::fs::remove_file(&entry.path) {
            Ok(()) => {
                result.deleted_files += 1;
                result.freed_bytes = result.freed_bytes.saturating_add(entry.size);
                removed_keys.insert(entry.rel_path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                removed_keys.insert(entry.rel_path);
            }
            Err(e) => {
                tracing::warn!(
                    "[Debug-Log] Failed to remove debug file {:?}: {}",
                    entry.path,
                    e
                );
            }
        }
    }
    prune_manifest_entries(&root, &removed_keys);
    Ok(result)
}

pub(crate) fn enforce_retention(cfg: &DebugLoggingConfig) -> Result<DebugCleanupResult, String> {
    let max_storage_mb = cfg.effective_max_storage_mb();
    let retention_days = cfg.effective_retention_days();
    if max_storage_mb == 0 && retention_days == 0 {
        return Ok(DebugCleanupResult::default());
    }

    // Only manage verified writer-owned files; unmanaged or tampered files are
    // neither deleted nor counted against the managed retention quota.
    let (root, mut managed) = collect_managed_debug_files(cfg)?;
    if managed.is_empty() {
        return Ok(DebugCleanupResult::default());
    }

    // Oldest first so we always evict earliest captures first.
    managed.sort_by_key(|(e, _)| e.timestamp);

    let cutoff = if retention_days > 0 {
        Some(chrono::Utc::now().naive_utc() - chrono::Duration::days(retention_days as i64))
    } else {
        None
    };
    let max_bytes = max_storage_mb.saturating_mul(1024 * 1024);

    let mut remaining_bytes: u64 = managed
        .iter()
        .fold(0u64, |acc, (e, _)| acc.saturating_add(e.size));
    let mut result = DebugCleanupResult::default();
    let mut removed_keys = HashSet::new();

    for (entry, record) in managed {
        let expired = cutoff.is_some_and(|c| entry.timestamp < c);
        let over_quota = max_bytes > 0 && remaining_bytes > max_bytes;
        if !expired && !over_quota {
            break;
        }
        if !verify_managed_file(&entry.path, &record) {
            continue;
        }
        match std::fs::remove_file(&entry.path) {
            Ok(()) => {
                result.deleted_files += 1;
                result.freed_bytes = result.freed_bytes.saturating_add(entry.size);
                remaining_bytes = remaining_bytes.saturating_sub(entry.size);
                removed_keys.insert(entry.rel_path);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                remaining_bytes = remaining_bytes.saturating_sub(entry.size);
                removed_keys.insert(entry.rel_path);
            }
            Err(e) => {
                tracing::warn!(
                    "[Debug-Log] Retention failed to remove {:?}: {}",
                    entry.path,
                    e
                );
            }
        }
    }

    prune_manifest_entries(&root, &removed_keys);

    if result.deleted_files > 0 {
        tracing::info!(
            "[Debug-Log] Retention pruned {} files ({} bytes freed)",
            result.deleted_files,
            result.freed_bytes
        );
    }

    Ok(result)
}

fn maybe_trigger_retention(cfg: &DebugLoggingConfig) {
    if cfg.effective_max_storage_mb() == 0 && cfg.effective_retention_days() == 0 {
        return;
    }
    let count = RETENTION_WRITE_COUNTER.fetch_add(1, Ordering::Relaxed) + 1;
    let now = chrono::Utc::now().timestamp();
    let last = RETENTION_LAST_RUN_EPOCH.load(Ordering::Relaxed);
    let due_by_count = count % RETENTION_WRITE_INTERVAL == 0;
    let due_by_time = now.saturating_sub(last) >= RETENTION_TIME_INTERVAL_SECS;
    if !due_by_count && !due_by_time {
        return;
    }
    if RETENTION_RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Relaxed)
        .is_err()
    {
        return;
    }
    RETENTION_LAST_RUN_EPOCH.store(now, Ordering::Relaxed);

    struct ResetGuard;
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            RETENTION_RUNNING.store(false, Ordering::Release);
        }
    }

    let cfg_clone = cfg.clone();
    tokio::task::spawn_blocking(move || {
        let _guard = ResetGuard;
        if let Err(e) = enforce_retention(&cfg_clone) {
            tracing::warn!("[Debug-Log] Background retention failed: {}", e);
        }
    });
}

// A timestamp and a trace ID are not unique under concurrent retries (#4303).
// Never truncate an earlier capture, even when two processes share a directory.
async fn write_new_payload(
    root: Option<PathBuf>,
    path: PathBuf,
    bytes: Vec<u8>,
) -> std::io::Result<()> {
    tokio::task::spawn_blocking(move || {
        use std::io::Write;
        let create = |path: &std::path::Path| {
            let mut opts = std::fs::OpenOptions::new();
            opts.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                opts.mode(0o600);
            }
            opts.open(path)
        };
        let (final_path, mut file) = match create(&path) {
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {
                let suffix = uuid::Uuid::new_v4().simple();
                let alt = path.with_extension(format!("{suffix}.json"));
                let f = create(&alt)?;
                (alt, f)
            }
            result => (path, result?),
        };
        file.write_all(&bytes)?;
        file.flush()?;
        drop(file);

        if let Some(root_dir) = root {
            if let Some(rel_path) = relative_manifest_key(&root_dir, &final_path) {
                append_managed_record(
                    &root_dir,
                    &ManagedDebugRecord {
                        rel_path,
                        size: bytes.len() as u64,
                        sha256: sha256_hex(&bytes),
                    },
                );
            }
        }
        Ok(())
    })
    .await?
}

pub async fn write_debug_payload(
    cfg: &DebugLoggingConfig,
    trace_id: Option<&str>,
    prefix: &str,
    payload: &Value,
) {
    if !is_enabled(cfg) {
        return;
    }

    let output_dir = match resolve_output_dir(cfg) {
        Some(dir) => dir,
        None => {
            tracing::warn!("[Debug-Log] Enabled but output_dir is not available.");
            return;
        }
    };

    if let Err(e) = fs::create_dir_all(&output_dir).await {
        tracing::warn!("[Debug-Log] Failed to create output dir: {}", e);
        return;
    }

    let filename = build_filename(prefix, trace_id);
    let path = output_dir.join(filename);

    match serde_json::to_vec(payload) {
        Ok(bytes) => {
            if let Err(e) = write_new_payload(Some(output_dir), path, bytes).await {
                tracing::warn!("[Debug-Log] Failed to write file: {}", e);
            } else {
                maybe_trigger_retention(cfg);
            }
        }
        Err(e) => {
            tracing::warn!("[Debug-Log] Failed to serialize payload: {}", e);
        }
    }
}

pub async fn write_exchange_payload(
    cfg: &DebugLoggingConfig,
    trace_id: Option<&str>,
    prefix: &str,
    payload: &Value,
) {
    if !is_enabled(cfg) {
        return;
    }

    let root_dir = resolve_output_dir(cfg);
    let output_dir = match resolve_exchange_output_dir(cfg) {
        Some(dir) => dir,
        None => {
            tracing::warn!("[Debug-Exchange] Enabled but output_dir is not available.");
            return;
        }
    };

    if let Err(e) = fs::create_dir_all(&output_dir).await {
        tracing::warn!("[Debug-Exchange] Failed to create output dir: {}", e);
        return;
    }

    let filename = build_filename(prefix, trace_id);
    let path = output_dir.join(filename);

    match serde_json::to_vec(payload) {
        Ok(bytes) => {
            if let Err(e) = write_new_payload(root_dir, path, bytes).await {
                tracing::warn!("[Debug-Exchange] Failed to write file: {}", e);
            } else {
                maybe_trigger_retention(cfg);
            }
        }
        Err(e) => {
            tracing::warn!("[Debug-Exchange] Failed to serialize payload: {}", e);
        }
    }
}

pub fn is_enabled(cfg: &DebugLoggingConfig) -> bool {
    // The live console subscribes to tracing events, not full request/response files (#4303).
    cfg.enabled
}

/// 解析 SSE 流式数据，提取 thinking 和正文内容
fn parse_sse_stream(raw: &str) -> (String, String) {
    let mut thinking_parts: Vec<String> = Vec::new();
    let mut content_parts: Vec<String> = Vec::new();

    for line in raw.lines() {
        let line = line.trim();
        if !line.starts_with("data: ") {
            continue;
        }
        let json_str = &line[6..]; // 去掉 "data: " 前缀
        if json_str.is_empty() || json_str == "[DONE]" {
            continue;
        }

        // 尝试解析 JSON
        if let Ok(parsed) = serde_json::from_str::<Value>(json_str) {
            // Gemini/v1internal 格式: response.candidates[0].content.parts[0]
            if let Some(candidates) = parsed
                .get("response")
                .and_then(|r| r.get("candidates"))
                .and_then(|c| c.as_array())
            {
                for candidate in candidates {
                    if let Some(parts) = candidate
                        .get("content")
                        .and_then(|c| c.get("parts"))
                        .and_then(|p| p.as_array())
                    {
                        for part in parts {
                            let text = part.get("text").and_then(|t| t.as_str()).unwrap_or("");
                            let is_thought = part
                                .get("thought")
                                .and_then(|t| t.as_bool())
                                .unwrap_or(false);

                            if !text.is_empty() {
                                if is_thought {
                                    thinking_parts.push(text.to_string());
                                } else {
                                    content_parts.push(text.to_string());
                                }
                            }
                        }
                    }
                }
            }
            // OpenAI 格式兼容: choices[0].delta.content
            else if let Some(choices) = parsed.get("choices").and_then(|c| c.as_array()) {
                for choice in choices {
                    if let Some(delta) = choice.get("delta") {
                        if let Some(content) = delta.get("content").and_then(|c| c.as_str()) {
                            if !content.is_empty() {
                                content_parts.push(content.to_string());
                            }
                        }
                    }
                }
            }
        }
    }

    (thinking_parts.join(""), content_parts.join(""))
}

pub fn wrap_stream_with_debug<S, E>(
    stream: std::pin::Pin<Box<S>>,
    cfg: DebugLoggingConfig,
    trace_id: String,
    prefix: &'static str,
    meta: Value,
) -> std::pin::Pin<Box<dyn futures::Stream<Item = Result<bytes::Bytes, E>> + Send>>
where
    S: futures::Stream<Item = Result<bytes::Bytes, E>> + Send + 'static,
    E: std::fmt::Display + Send + 'static,
{
    if !is_enabled(&cfg) {
        return stream;
    }

    let wrapped = async_stream::stream! {
        let mut capture = BoundedStreamCapture::new();
        let mut inner = stream;
        while let Some(item) = inner.next().await {
            if let Ok(bytes) = &item {
                capture.push(bytes);
            }
            yield item;
        }

        let raw_text = String::from_utf8_lossy(&capture.bounded_bytes()).to_string();
        let (thinking_content, response_content) = parse_sse_stream(&raw_text);

        let mut payload = serde_json::json!({
            "kind": prefix,
            "trace_id": trace_id,
            "meta": meta,
            "raw_stream": raw_text,
            "raw_stream_bytes": capture.total_bytes,
            "truncated": capture.truncated(),
        });

        // 只有在有内容时才添加对应字段
        if !thinking_content.is_empty() {
            payload["thinking_content"] = serde_json::Value::String(thinking_content);
        }
        if !response_content.is_empty() {
            payload["response_content"] = serde_json::Value::String(response_content);
        }

        write_exchange_payload(&cfg, Some(&payload["trace_id"].as_str().unwrap_or("unknown")), prefix, &payload).await;
    };

    Box::pin(wrapped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use futures::{stream, StreamExt};

    #[test]
    fn build_filename_sanitizes_trace_id() {
        let name = build_filename("req", Some("../../etc/passwd:evil\\id"));
        assert!(!name.contains('/'));
        assert!(!name.contains('\\'));
        assert!(!name.contains(':'));
        assert!(!name.contains(".."));
        assert!(name.ends_with("_req.json"));

        let empty = build_filename("req", Some("///"));
        assert!(empty.ends_with("_unknown_req.json"));
    }
}
