//! Agent tasks use the official AGY runtime, independently of the API proxy.
#[cfg(target_os = "linux")]
mod confinement;
mod db;
mod initialize;
#[cfg(target_os = "linux")]
mod linux;
mod mcp;
mod profiles;
mod queue;
mod worker;

use db::{msg, Store};
use profiles::{Instance, Owners, State};
use queue::Scheduler;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{net::TcpListener, sync::Mutex, task::JoinHandle};
use tokio_util::sync::CancellationToken;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    enabled: bool,
    root: String,
    port: u16,
    concurrency: usize,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    instances: Vec<Instance>,
    // A transient assertion from the visible account catalog, never stored.
    #[serde(default, skip_serializing)]
    expected_bindings: std::collections::HashMap<String, String>,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            root: String::new(),
            port: 8046,
            concurrency: 2,
            instances: Vec::new(),
            expected_bindings: Default::default(),
        }
    }
}

impl Settings {
    fn validate(&mut self) -> Result<(), String> {
        if !(1..=4).contains(&self.concurrency) || self.port < 1024 || self.port == 8045 {
            return Err("Use 1–4 workers and a port from 1024 to 65535 other than 8045".into());
        }
        if self.enabled || !self.root.is_empty() {
            self.root = queue::directory(&self.root, None)?;
        }
        profiles::validate(self)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct TaskRequest {
    #[serde(default)]
    instance: Option<String>,
    workspace: String,
    task: String,
    model: Option<String>,
    #[serde(default = "default_timeout")]
    timeout_secs: u64,
}

fn default_timeout() -> u64 {
    600
}

impl TaskRequest {
    fn validate(&mut self, root: &Path) -> Result<(), String> {
        self.workspace = queue::directory(&self.workspace, Some(root))?;
        if self.task.trim().is_empty() || self.task.len() > 32768 {
            return Err("Task must contain 1–32768 UTF-8 bytes".into());
        }
        if !(10..=3600).contains(&self.timeout_secs) {
            return Err("Timeout must be 10–3600 seconds".into());
        }
        if self
            .model
            .as_ref()
            .is_some_and(|m| m.is_empty() || m.len() > 180 || m.chars().any(char::is_control))
        {
            return Err("Invalid AGY model ID".into());
        }
        Ok(())
    }
}

#[derive(Default, Clone)]
struct Progress {
    auth: Option<State>,
    pid: Option<u32>,
    session_id: Option<String>,
    text: String,
}
struct Outcome {
    session_id: String,
    text: String,
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
enum Status {
    Queued,
    Running,
    Succeeded,
    Failed,
    TimedOut,
    Cancelled,
    Interrupted,
}

impl Status {
    fn active(self) -> bool {
        matches!(self, Self::Queued | Self::Running)
    }
}

#[derive(Clone, Serialize, Deserialize)]
struct Job {
    id: String,
    #[serde(flatten)]
    request: TaskRequest,
    status: Status,
    created_at: i64,
    started_at: Option<i64>,
    finished_at: Option<i64>,
    pid: Option<u32>,
    rss_bytes: Option<u64>,
    session_id: Option<String>,
    text: String,
    error: Option<String>,
    parent_id: Option<String>,
}
impl Job {
    fn finish(&mut self, status: Status, error: Option<String>) {
        self.status = status;
        self.finished_at = Some(chrono::Utc::now().timestamp_millis());
        self.error = error;
        self.pid = None;
        self.rss_bytes = None;
    }
}

const LOGIN_CHANGED: &str =
    "AGY login changed or unavailable. Check agy login and re-enable scheduling.";

pub(crate) fn migration_guard(dir: &Path) -> Result<Option<std::fs::File>, String> {
    let root = dir.join("agy-dispatch");
    root.exists()
        .then(|| db::lock(&root))
        .transpose()
        .map_err(|_| "Stop AGY scheduling before moving application data".to_owned())
}

// Recheck the cached path immediately before each spawn. CLI Sync may replace the
// original binary with a script while the scheduler is idle.
fn native_command(exe: &Path) -> std::io::Result<tokio::process::Command> {
    use std::io::Read;
    let mut header = [0u8; 4];
    std::fs::File::open(exe)?.read_exact(&mut header)?;
    let valid = if cfg!(windows) {
        header.starts_with(b"MZ")
    } else if cfg!(target_os = "macos") {
        matches!(
            u32::from_be_bytes(header),
            0xcafebabe | 0xcafebabf | 0xcffaedfe | 0xfeedfacf
        )
    } else {
        header == *b"\x7fELF"
    };
    if !valid || exe.canonicalize()? != exe {
        return Err(std::io::Error::other(
            "AGY path changed or is not a native executable",
        ));
    }
    let mut cmd = tokio::process::Command::new(exe);
    #[cfg(target_os = "linux")]
    if std::env::var_os("APPIMAGE").is_some() {
        crate::modules::process::clean_appimage_env(cmd.as_std_mut());
    }
    cmd.env_remove("GOOGLE_GEMINI_BASE_URL")
        .env_remove("GEMINI_API_KEY")
        .env_remove("GOOGLE_API_KEY")
        .env_remove("GOOGLE_GENAI_USE_VERTEXAI");
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    Ok(cmd)
}

async fn login_id(exe: &Path) -> Result<String, String> {
    command_identity(native_command(exe).map_err(msg)?)
        .await
        .map_err(|_| "Cannot verify AGY login. Run agy login in the official CLI.".into())
}

async fn command_identity(mut cmd: tokio::process::Command) -> Result<String, State> {
    cmd.args(["login", "--status"])
        .kill_on_drop(true)
        .stdin(Stdio::null())
        .stderr(Stdio::piped());
    let output = tokio::time::timeout(Duration::from_secs(8), cmd.output())
        .await
        .map_err(|_| State::Error)?
        .map_err(|_| State::Error)?;
    if output.status.code() == Some(1) {
        let message = String::from_utf8_lossy(&output.stderr).to_ascii_lowercase();
        return Err(
            if message.contains("not signed in") && !message.contains("keyring") {
                State::SignedOut
            } else {
                State::Error
            },
        );
    }
    // Use a fingerprint, not an email, to bind follow-ups and pending jobs.
    // Never read CLI credentials or copy a token out of the account manager.
    let line = String::from_utf8_lossy(&output.stdout);
    let identity = line
        .trim()
        .strip_prefix("Signed in as ")
        .and_then(|s| s.split_whitespace().next())
        .filter(|s| output.status.success() && s.contains('@') && !line.trim().contains('\n'))
        .ok_or(State::Error)?;
    Ok(profiles::fingerprint(identity))
}

struct Live {
    _owner: std::fs::File,
    owners: Owners,
    stop: CancellationToken,
    scheduler: Arc<Scheduler>,
    engine: JoinHandle<Result<(), String>>,
    server: JoinHandle<Result<(), String>>,
}
impl Live {
    async fn shutdown(self) -> Result<(), String> {
        self.stop.cancel();
        let (server, engine) = tokio::join!(self.server, self.engine);
        server.map_err(msg)?.and(engine.map_err(msg)?)
    }

    fn healthy(&self) -> bool {
        !self.stop.is_cancelled() && !self.engine.is_finished() && !self.server.is_finished()
    }
}

#[derive(Default)]
struct Gateway {
    settings: Settings,
    live: Option<Live>,
    error: Option<String>,
    cli: Option<PathBuf>,
    signed_in: Option<bool>,
}

#[derive(Clone, Copy, PartialEq)]
enum Start {
    Desktop,
    Restore,
    Standalone,
}

impl Gateway {
    async fn start(&mut self, mut settings: Settings, mode: Start) -> Result<(), String> {
        if self.live.is_some() {
            return Err("Stop scheduling before changing the configuration".into());
        }
        let expected_root = settings.root.clone();
        let expected_instances = settings.instances.clone();
        settings.validate()?;
        if mode == Start::Restore
            && (settings.root != expected_root || settings.instances != expected_instances)
        {
            return Err("Authorized directory changed. Re-enable AGY scheduling.".into());
        }
        let dir = db::directory()?;
        let owner = db::lock(&dir)?;
        let mut store = Store::open(&dir)?;
        store.recover()?;
        self.cli = crate::modules::cli_handler::official_agy_path().ok();
        let exe = self
            .cli
            .clone()
            .ok_or("Set the path to the native AGY executable in Settings")?;
        self.signed_in = None;
        let owners = if settings.instances.is_empty() {
            let login = login_id(&exe).await;
            self.signed_in = Some(login.is_ok());
            let login = login?;
            if mode == Start::Restore
                && store.get("login")?.as_ref().and_then(Value::as_str) != Some(&login)
            {
                self.signed_in = Some(false);
                return Err(LOGIN_CHANGED.into());
            }
            Owners {
                login: Some(login),
                ..Owners::default()
            }
        } else if mode == Start::Restore {
            let mut owners = Owners::load(&store)?;
            owners.login = None;
            for item in &settings.instances {
                owners.owner(Some(&item.name))?;
            }
            owners
        } else {
            let current = Owners::bind(&settings)?;
            if mode == Start::Desktop
                && (settings.expected_bindings.len() != settings.instances.len()
                    || settings.instances.iter().any(|item| {
                        settings.expected_bindings.get(&item.account_id)
                            != current.keys.get(&item.name)
                    }))
            {
                return Err("AGY_ACCOUNT_CHANGED: refresh the account list".into());
            }
            current
        };
        settings.expected_bindings.clear();
        let listener = TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, settings.port))
            .await
            .map_err(|e| format!("Cannot listen on 127.0.0.1:{} ({e})", settings.port))?;
        let secret = format!(
            "{}{}",
            uuid::Uuid::new_v4().simple(),
            uuid::Uuid::new_v4().simple()
        );
        let endpoint = db::Endpoint::publish(&dir, settings.port, &secret)?;
        if mode == Start::Desktop {
            store.configure(&settings, &owners)?;
        }
        let stop = CancellationToken::new();
        let (scheduler, engine) =
            Scheduler::start(store, settings.clone(), exe, owners.clone(), stop.clone());
        let control = stop.clone();
        let handle = scheduler.clone();
        let server = tokio::spawn(async move {
            let result = mcp::serve(listener, secret, handle, control.clone())
                .await
                .map_err(msg);
            drop(endpoint);
            control.cancel();
            result
        });
        self.live = Some(Live {
            _owner: owner,
            owners,
            stop,
            scheduler,
            engine,
            server,
        });
        self.settings = settings;
        self.error = None;
        Ok(())
    }

    async fn stop(&mut self) -> Result<(), String> {
        self.signed_in = None;
        if let Some(live) = self.live.take() {
            live.shutdown().await?;
        }
        Ok(())
    }

    async fn configure(&mut self, mut settings: Settings) -> Result<(), String> {
        if settings.enabled {
            return self.start(settings, Start::Desktop).await;
        }
        let stopping = self.stop().await;
        if self.settings.enabled {
            // A removed workspace must never prevent turning the service off.
            settings = self.settings.clone();
            settings.enabled = false;
        } else {
            settings.validate()?;
        }
        let dir = db::directory()?;
        let _owner = db::lock(&dir)?;
        let mut store = Store::open(&dir)?;
        if !self.settings.enabled && settings.instances != self.settings.instances {
            store.configure(&settings, &Owners::bind(&settings)?)?;
        } else {
            store.put("settings", &json!(settings))?;
        }
        self.settings = settings;
        self.error = None;
        store.recover()?;
        stopping
    }

    async fn action(&mut self, action: &str, args: Value) -> Result<Value, String> {
        if self.live.as_ref().is_some_and(|s| !s.healthy()) {
            self.error = Some(
                self.stop()
                    .await
                    .err()
                    .unwrap_or_else(|| "AGY scheduler stopped unexpectedly".into()),
            );
        }
        if action == "configure" {
            let result = self
                .configure(serde_json::from_value(args).map_err(msg)?)
                .await;
            if let Err(e) = &result {
                self.error = Some(e.clone());
            }
            return result.map(|_| Value::Null);
        }
        let mut result = if let Some(live) = &self.live {
            live.scheduler.call(action, args).await?
        } else {
            match action {
                "snapshot" => {
                    queue::offline(&Store::open(&db::directory()?)?, &self.settings, &args)?
                }
                "clear" => {
                    let dir = db::directory()?;
                    let _owner = db::lock(&dir)?;
                    let store = Store::open(&dir)?;
                    queue::clear(&store, &self.settings, &Owners::load(&store)?, &args)?
                }
                _ => return Err("Enable AGY scheduling first".into()),
            }
        };
        if action == "snapshot" {
            result["settings"] = json!(self.settings);
            result["settings"]["instances"] = json!(self.settings.instances);
            result["running"] = json!(self.live.is_some());
            result["signed_in"] = json!(self.signed_in);
            result["error"] = json!(self.error);
            result["cli"] = json!(self.cli);
            result["command"] = Value::String(install_command()?);
        }
        Ok(result)
    }
}

fn install_command() -> Result<String, String> {
    Ok(format!(
        "codex mcp add agy-local -- {} agy-mcp",
        quoted_executable()?
    ))
}

fn quoted_executable() -> Result<String, String> {
    let exe = std::env::current_exe().map_err(msg)?;
    #[cfg(target_os = "linux")]
    let exe = std::env::var_os("APPIMAGE")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute() && p.is_file())
        .unwrap_or(exe);
    let path = exe.to_str().ok_or("Non-UTF8 program path")?;
    #[cfg(windows)]
    let quoted = path.replace('\'', "''");
    #[cfg(not(windows))]
    let quoted = path.replace('\'', r"'\''");
    Ok(format!("'{quoted}'"))
}

static EXITING: std::sync::LazyLock<CancellationToken> =
    std::sync::LazyLock::new(CancellationToken::new);
static PROBES: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
static DESKTOP: Mutex<Option<Gateway>> = Mutex::const_new(None);

async fn desktop() -> tokio::sync::MappedMutexGuard<'static, Gateway> {
    let mut state = DESKTOP.lock().await;
    if EXITING.is_cancelled() {
        state.get_or_insert_with(Gateway::default);
    }
    if state.is_none() {
        let mut gateway = Gateway {
            cli: crate::modules::cli_handler::official_agy_path().ok(),
            ..Default::default()
        };
        let settings = db::directory().and_then(|dir| {
            let mut store = Store::open(&dir)?;
            if let Ok(_owner) = db::lock(&dir) {
                store.recover()?;
            }
            store.settings()
        });
        match settings {
            Ok(settings) => {
                gateway.settings = settings.clone();
                if settings.enabled {
                    if let Err(e) = gateway.start(settings, Start::Restore).await {
                        gateway.error = Some(e);
                    }
                }
            }
            Err(e) => gateway.error = Some(e),
        }
        *state = Some(gateway);
    }
    tokio::sync::MutexGuard::map(state, |s| s.as_mut().expect("initialized"))
}

pub(crate) async fn restore() {
    drop(desktop().await);
}

pub(crate) async fn shutdown() {
    EXITING.cancel();
    // Let cancelled probes drop their process handles and private runtimes.
    let _probes = PROBES.acquire_many(2).await;
    let mut state = DESKTOP.lock().await;
    if let Some(gateway) = state.as_mut() {
        if let Err(e) = gateway.stop().await {
            tracing::warn!("AGY shutdown: {e}");
        }
    }
}

#[tauri::command]
pub(crate) async fn agy_dispatch(action: String, args: Value) -> Result<Value, String> {
    if EXITING.is_cancelled() {
        return Err("AGY scheduler is shutting down".into());
    }
    // These are desktop-only operations, deliberately absent from MCP.
    if action == "catalog" {
        return profiles::catalog();
    }
    let mut state = desktop().await;
    if EXITING.is_cancelled() {
        return Err("AGY scheduler is shutting down".into());
    }
    if action == "checked" {
        return Err("Unknown AGY task action".into());
    }
    if action == "initialize_instance" {
        if state.settings.enabled || state.live.is_some() {
            return Err("Stop AGY scheduling before initializing instances".into());
        }
        // Own the scheduler lock across setup, never the desktop mutex. A
        // concurrent enable or migration must fail before any data is moved.
        let _probe = PROBES
            .try_acquire()
            .map_err(|_| "AGY login checks are busy")?;
        let _owner = db::lock(&db::directory()?)?;
        drop(state);
        return tokio::select! {
            biased;
            _ = EXITING.cancelled() => Err("AGY scheduler is shutting down".into()),
            value = initialize::desktop(args) => value,
        };
    }
    if action == "check_instance" {
        let _probe = PROBES
            .try_acquire()
            .map_err(|_| "AGY login checks are busy")?;
        let id = args["account_id"].as_str().ok_or("Choose an AGY account")?;
        let expected = args["binding"].as_str();
        let target = state.live.as_ref().and_then(|live| {
            let instance = state
                .settings
                .instances
                .iter()
                .find(|i| i.account_id == id)?;
            let key = live.owners.keys.get(&instance.name)?;
            Some((live.scheduler.clone(), instance.name.clone(), key.clone()))
        });
        drop(state);
        if expected.is_some_and(|binding| target.as_ref().is_some_and(|t| t.2 != binding)) {
            return Ok(json!({"status":State::Mismatch}));
        }
        let status = tokio::select! {
            _=EXITING.cancelled()=>return Err("AGY scheduler is shutting down".into()),
            status=profiles::check(id,expected.or_else(||target.as_ref().map(|t|t.2.as_str())))=>status,
        };
        drop(_probe);
        if let Some((scheduler, name, _)) = target {
            let _ = scheduler
                .call("checked", json!({"instance":name,"status":status}))
                .await;
        }
        return Ok(json!({"status":status}));
    }
    state.action(&action, args).await
}

const HELP: &str = "AGY local task scheduler (no API proxy)
  antigravity-tools agy-gateway --root <absolute workspace> [--port 8046] [--concurrency 2]
      [--instance name=account-id [--project name=/absolute/path] ...]
  antigravity-tools agy-instances    List eligible managed accounts and isolated login commands
  antigravity-tools agy-instances --init-all | --init <account-id>
      Check isolated logins and reuse matching managed grants. Does not enable scheduling.
  antigravity-tools agy-login --account <account-id> [--status|--logout]
  antigravity-tools agy-mcp     Bridge MCP stdio to a running local scheduler
Without --instance use agy login first. Isolated logins require Linux and an unlocked desktop keyring.
Press Ctrl+C to cancel outstanding tasks and stop the gateway.";

pub(crate) async fn cli(args: &[String]) -> Result<(), String> {
    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!("{HELP}");
        return Ok(());
    }
    if args[1] == "agy-mcp" {
        if args.len() != 2 {
            return Err(HELP.into());
        }
        let (port, secret) = db::endpoint()?;
        return mcp::bridge(port, &secret).await;
    }
    if args[1] == "agy-instances" && args.len() == 2 {
        println!(
            "{}",
            serde_json::to_string_pretty(&profiles::catalog()?).map_err(msg)?
        );
        return Ok(());
    }
    if args[1] == "agy-instances" {
        let target = match &args[2..] {
            [flag] if flag == "--init-all" => None,
            [flag, id] if flag == "--init" => Some(id.as_str()),
            _ => return Err(HELP.into()),
        };
        return tokio::select! {
            biased;
            _ = shutdown_signal() => Err("AGY initialization interrupted".into()),
            result = initialize::cli(target) => result,
        };
    }
    if args[1] == "agy-login" {
        if !(4..=5).contains(&args.len()) || args[2] != "--account" {
            return Err(HELP.into());
        }
        let action = match args.get(4).map(String::as_str) {
            None => "login",
            Some(flag @ ("--status" | "--logout")) => flag,
            _ => return Err(HELP.into()),
        };
        let item = if action == "--logout" {
            profiles::indexed(&args[3])
        } else {
            profiles::account(&args[3], None)
        }
        .map_err(State::message)?;
        #[cfg(target_os = "linux")]
        return linux::login(&item, action).await;
        #[cfg(not(target_os = "linux"))]
        {
            let _ = (item, action);
            return Err(State::Unsupported.message().into());
        }
    }
    if args[1] != "agy-gateway" {
        return Err(HELP.into());
    }
    let mut settings = Settings {
        enabled: true,
        ..Settings::default()
    };
    let mut options = args[2..].iter();
    while let Some(name) = options.next() {
        let value = options.next().ok_or(HELP)?;
        match name.as_str() {
            "--root" => settings.root = value.clone(),
            "--port" => settings.port = value.parse().map_err(|_| HELP)?,
            "--concurrency" => settings.concurrency = value.parse().map_err(|_| HELP)?,
            "--instance" => {
                let (name, id) = value.split_once('=').ok_or(HELP)?;
                settings.instances.push(Instance {
                    name: name.to_owned(),
                    account_id: id.to_owned(),
                    project: String::new(),
                });
            }
            "--project" => {
                let (name, path) = value.split_once('=').ok_or(HELP)?;
                let item = settings
                    .instances
                    .iter_mut()
                    .find(|i| i.name == name && i.project.is_empty())
                    .ok_or(HELP)?;
                if path.is_empty() {
                    return Err(HELP.into());
                }
                item.project = path.to_owned();
            }
            _ => return Err(HELP.into()),
        }
    }
    let mut gateway = Gateway::default();
    gateway.start(settings, Start::Standalone).await?;
    eprintln!(
        "AGY scheduler listening on 127.0.0.1:{} (Ctrl+C to stop)",
        gateway.settings.port
    );
    let token = gateway.live.as_ref().expect("started").stop.clone();
    tokio::select! {
        _=shutdown_signal()=>{},
        _=token.cancelled()=>{},
    }
    gateway.stop().await
}

async fn shutdown_signal() {
    #[cfg(unix)]
    let terminate = async {
        if let Ok(mut signal) =
            tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
        {
            signal.recv().await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();
    tokio::select! {
        _=tokio::signal::ctrl_c()=>{},
        _=terminate=>{},
    }
}
