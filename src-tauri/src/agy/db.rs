//! Local-only scheduler state. Never serialize the account store or proxy configuration.
use super::{Job, Owners, Settings, Status};
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::{fs, path::Path, time::Duration};

pub(super) struct Store(Connection);

pub(super) fn directory() -> Result<std::path::PathBuf, String> {
    let dir = crate::modules::account::get_data_dir()?.join("agy-dispatch");
    let mut builder = fs::DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    if let Err(e) = builder.create(&dir) {
        if e.kind() != std::io::ErrorKind::AlreadyExists {
            return Err(e.to_string());
        }
    }
    let meta = dir.symlink_metadata().map_err(msg)?;
    if !meta.is_dir() || meta.is_symlink() {
        return Err("Invalid AGY data directory".into());
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if meta.mode() & 0o077 != 0 {
            return Err("The AGY data directory must be private (0700)".into());
        }
    }
    Ok(dir)
}

pub(super) fn msg(error: impl std::fmt::Display) -> String {
    error.to_string()
}

fn try_owner(dir: &Path) -> Result<Option<fs::File>, String> {
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("owner.lock"))
        .map_err(msg)?;
    match file.try_lock() {
        Ok(()) => Ok(Some(file)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(e) => Err(msg(e)),
    }
}

pub(super) fn lock(dir: &Path) -> Result<fs::File, String> {
    let owner = try_owner(dir)?.ok_or("AGY scheduler is already running in another process")?;
    // A crash can leave an obsolete capability. Clear it before validating a new login.
    for name in ["endpoint.json", "endpoint.tmp"] {
        if let Err(e) = fs::remove_file(dir.join(name)) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(msg(e));
            }
        }
    }
    Ok(owner)
}

// The MCP bridge validates this capability before every POST. Keep it separate
// from the task journal so even a long SQLite write cannot stall a client.
pub(super) struct Endpoint(std::path::PathBuf);

impl Endpoint {
    pub fn publish(dir: &Path, port: u16, secret: &str) -> Result<Self, String> {
        use std::io::Write;
        let temp = dir.join("endpoint.tmp");
        let path = dir.join("endpoint.json");
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp).map_err(msg)?;
        let write = file.write_all(json!({"port":port,"secret":secret}).to_string().as_bytes());
        drop(file);
        if let Err(e) = write.and_then(|_| fs::rename(&temp, &path)) {
            let _ = fs::remove_file(temp);
            return Err(msg(e));
        }
        Ok(Self(path))
    }
}
impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

pub(super) fn endpoint() -> Result<(u16, String), String> {
    let dir = directory()?;
    if try_owner(&dir)?.is_some() {
        return Err("Start AGY scheduling in Antigravity Tools first".into());
    }
    let raw = fs::read(dir.join("endpoint.json")).map_err(|_| "AGY scheduler not ready")?;
    let endpoint: Value = serde_json::from_slice(&raw).map_err(msg)?;
    let port = endpoint["port"]
        .as_u64()
        .and_then(|v| u16::try_from(v).ok())
        .filter(|p| *p >= 1024 && *p != 8045)
        .ok_or("Invalid scheduler port")?;
    let secret = endpoint["secret"]
        .as_str()
        .filter(|s| s.len() == 64)
        .ok_or("Invalid scheduler key")?;
    Ok((port, secret.to_owned()))
}

impl Store {
    pub fn open(dir: &Path) -> Result<Self, String> {
        let db = Connection::open(dir.join("tasks.sqlite3")).map_err(msg)?;
        db.busy_timeout(Duration::from_secs(2)).map_err(msg)?;
        db.execute_batch(
            "PRAGMA secure_delete = ON;
             CREATE TABLE IF NOT EXISTS options (name TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS jobs (
                 id TEXT PRIMARY KEY, active INTEGER NOT NULL, owner TEXT NOT NULL,
                 summary TEXT NOT NULL, payload TEXT NOT NULL
             );",
        )
        .map_err(msg)?;
        Ok(Self(db))
    }

    pub fn settings(&self) -> Result<Settings, String> {
        self.get("settings")?
            .map(serde_json::from_value)
            .transpose()
            .map(|s| s.unwrap_or_default())
            .map_err(msg)
    }

    pub fn get(&self, key: &str) -> Result<Option<Value>, String> {
        let raw: Option<String> = self
            .0
            .query_row("SELECT value FROM options WHERE name=?1", [key], |r| {
                r.get(0)
            })
            .optional()
            .map_err(msg)?;
        raw.map(|raw| serde_json::from_str(&raw))
            .transpose()
            .map_err(msg)
    }

    pub fn put(&self, key: &str, value: &Value) -> Result<(), String> {
        self.0
            .execute(
                "INSERT OR REPLACE INTO options (name,value) VALUES (?1,?2)",
                params![key, value.to_string()],
            )
            .map_err(msg)?;
        Ok(())
    }

    // Never expose a new routing table with a previous account's bindings.
    pub fn configure(&self, settings: &Settings, owners: &Owners) -> Result<(), String> {
        let tx = self.0.unchecked_transaction().map_err(msg)?;
        self.put("settings", &json!(settings))?;
        self.put("instance_keys", &json!(owners.keys))?;
        if let Some(login) = &owners.login {
            self.put("login", &json!(login))?;
        }
        tx.commit().map_err(msg)
    }

    pub fn save(&mut self, job: &Job, owner: &str) -> Result<(), String> {
        let tx = self.0.transaction().map_err(msg)?;
        let active = job.status.active();
        let mut summary = job.clone();
        summary.request.task = job.request.task.chars().take(140).collect();
        summary.text.clear();
        tx.execute(
            "INSERT INTO jobs (id,active,owner,summary,payload) VALUES (?1,?2,?3,?4,?5)
             ON CONFLICT(id) DO UPDATE SET active=excluded.active,
                summary=excluded.summary,payload=excluded.payload",
            params![
                job.id,
                active,
                owner,
                serde_json::to_string(&summary).map_err(msg)?,
                serde_json::to_string(job).map_err(msg)?
            ],
        )
        .map_err(msg)?;
        if !active {
            // An older job can finish after hundreds of newer ones. Keep its
            // result available to the polling client even when history is full.
            tx.execute(
                "DELETE FROM jobs WHERE rowid IN (
                    SELECT rowid FROM jobs WHERE active=0 AND owner=?1
                    ORDER BY json_extract(summary, '$.finished_at') DESC, rowid DESC
                    LIMIT -1 OFFSET 100
                )",
                [owner],
            )
            .map_err(msg)?;
        }
        tx.commit().map_err(msg)
    }

    pub fn load(&self, id: &str) -> Result<(Job, String), String> {
        let (payload, owner): (String, String) = self
            .0
            .query_row("SELECT payload,owner FROM jobs WHERE id=?1", [id], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()
            .map_err(msg)?
            .ok_or("Task not found")?;
        Ok((serde_json::from_str(&payload).map_err(msg)?, owner))
    }

    pub fn list(&self, owner: Option<&str>) -> Result<Vec<Job>, String> {
        let mut stmt = self
            .0
            .prepare("SELECT summary FROM jobs WHERE owner=?1 OR (?1 IS NULL AND active=1) ORDER BY rowid DESC")
            .map_err(msg)?;
        let rows = stmt
            .query_map([owner], |r| r.get::<_, String>(0))
            .map_err(msg)?;
        rows.map(|row| serde_json::from_str(&row.map_err(msg)?).map_err(msg))
            .collect()
    }

    // Called only by the exclusive owner. Never replay a prompt on recovery.
    pub fn recover(&mut self) -> Result<(), String> {
        for summary in self.list(None)? {
            let (mut job, owner) = self.load(&summary.id)?;
            job.finish(
                Status::Interrupted,
                Some("AGY scheduler exited before completion".into()),
            );
            self.save(&job, &owner)?;
        }
        Ok(())
    }

    pub fn clear(&self, owner: &str) -> Result<usize, String> {
        self.0
            .execute("DELETE FROM jobs WHERE active=0 AND owner=?1", [owner])
            .map_err(msg)
    }
}
