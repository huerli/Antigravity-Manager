//! An instance owns a persistent private HOME and encrypted Secret Service
//! collection. The *only* item written to the desktop keyring is a random
//! unlock key for that collection, created only on explicit login/enrollment.
//! An explicit initialization may reuse the matching manager authorization.
//! The default AGY login and all other accounts' keyrings stay untouched.
use super::{
    confinement,
    initialize::{grant, Source},
    profiles::{self, Account, State},
};
use rand::{distributions::Alphanumeric, Rng};
use std::{
    fs::{self, File},
    io,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tempfile::TempDir;
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
    process::{Child, Command},
    time::{sleep, timeout},
};
use zeroize::Zeroizing;

const BUS: &str = "/usr/bin/dbus-daemon";
const SEND: &str = "/usr/bin/dbus-send";
const RING: &str = "/usr/bin/gnome-keyring-daemon";
const SECRET: &str = "/usr/bin/secret-tool";
const STARTUP: Duration = Duration::from_secs(8);
const COLLECTION: &str = ".local/share/keyrings/login.keyring";

// Deliberately omit the session bus's usual activation directories. If the
// private provider dies, D-Bus must not activate a shared replacement.
const POLICY: &str = r#"<busconfig><type>session</type><listen>unix:tmpdir=/tmp</listen>
<auth>EXTERNAL</auth><policy context="default">
<allow user="*"/><allow own="*"/><allow send_destination="*"/><allow receive_sender="*"/>
</policy></busconfig>"#;

pub(super) fn supported() -> bool {
    confinement::supported()
        && [BUS, SEND, RING, SECRET]
            .iter()
            .all(|p| Path::new(p).is_file())
}

fn home() -> Result<PathBuf, State> {
    dirs::home_dir()
        .filter(|p| p.is_absolute() && p.parent().is_some())
        .and_then(|p| p.canonicalize().ok())
        .ok_or(State::Error)
}

fn base() -> Result<PathBuf, State> {
    Ok(home()?.join(".local/share/antigravity-tools/agy-instances"))
}

pub(super) fn validate_root(root: &Path) -> Result<(), String> {
    if ["/proc", "/sys", "/dev", "/run", "/etc"]
        .iter()
        .any(|p| root.starts_with(p))
        || ["/tmp", "/var", "/var/tmp", "/usr", "/home"]
            .iter()
            .any(|p| root == Path::new(p))
    {
        return Err(
            "Choose a specific project outside system and shared runtime directories".into(),
        );
    }
    let home = home().map_err(State::message)?;
    let private = [
        base().map_err(State::message)?,
        crate::modules::account::get_data_dir()?
            .canonicalize()
            .map_err(super::db::msg)?,
        home.join(".gemini"),
        home.join(".local/share/keyrings"),
        home.join(".config/orca"),
        home.join(".codex"),
        home.join(".ssh"),
    ];
    if private.iter().any(|p| {
        let actual = p.canonicalize().unwrap_or_else(|_| p.clone());
        root.starts_with(p)
            || p.starts_with(root)
            || root.starts_with(&actual)
            || actual.starts_with(root)
    }) {
        return Err(
            "Choose a project directory separate from AGY and private application data".into(),
        );
    }
    Ok(())
}

fn private_dir(path: &Path) -> Result<(), State> {
    if let Err(e) = fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(path)
    {
        if e.kind() != io::ErrorKind::AlreadyExists {
            return Err(State::Error);
        }
    }
    let meta = path.symlink_metadata().map_err(|_| State::Error)?;
    // SAFETY: geteuid takes no arguments and has no memory preconditions.
    if !meta.is_dir()
        || meta.mode() & 0o777 != 0o700
        || meta.uid() != unsafe { libc::geteuid() }
        || path.canonicalize().as_deref().ok() != Some(path)
    {
        return Err(State::Error);
    }
    Ok(())
}

// Bind children to the lifetime of the spawning process. Normal exit still
// explicitly terminates and reaps the services before releasing the lock.
fn managed(cmd: &mut Command) -> &mut Command {
    cmd.kill_on_drop(true);
    let parent = std::process::id();
    // SAFETY: async-signal-safe Linux syscalls only after fork.
    unsafe {
        cmd.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL, 0, 0, 0) < 0 {
                return Err(io::Error::last_os_error());
            }
            if libc::getppid() as u32 != parent {
                return Err(io::Error::from_raw_os_error(libc::ESRCH));
            }
            Ok(())
        });
    }
    cmd
}

fn private_env(cmd: &mut Command, home: &Path, run: &Path, address: &str) {
    cmd.env_clear()
        .current_dir(home)
        .env("HOME", home)
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("XDG_DATA_HOME", home.join(".local/share"))
        .env("XDG_CONFIG_HOME", home.join(".config"))
        .env("XDG_STATE_HOME", home.join(".local/state"))
        .env("XDG_CACHE_HOME", home.join(".cache"))
        .env("XDG_RUNTIME_DIR", run)
        .env("TMPDIR", home.join("tmp"))
        .env("DBUS_SESSION_BUS_ADDRESS", address);
    managed(cmd);
}

fn desktop_key(key: &str, create: bool) -> Result<Command, State> {
    let mut cmd = Command::new(SECRET);
    cmd.env_clear()
        .current_dir("/")
        .env("PATH", "/usr/bin:/bin")
        .env("LANG", "C.UTF-8")
        .env("HOME", home()?)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped());
    for name in ["DBUS_SESSION_BUS_ADDRESS", "XDG_RUNTIME_DIR"] {
        if let Some(value) = std::env::var_os(name) {
            cmd.env(name, value);
        }
    }
    if create {
        cmd.args(["store", "--label=Antigravity Tools AGY instance"])
            .stdin(Stdio::piped());
    } else {
        cmd.arg("lookup");
    }
    cmd.args(["application", "antigravity-tools-agy-v1", "profile", key]);
    managed(&mut cmd);
    Ok(cmd)
}

async fn send_key(child: &mut Child, key: &[u8]) -> Result<(), State> {
    let mut stdin = child.stdin.take().ok_or(State::Error)?;
    stdin.write_all(key).await.map_err(|_| State::Error)
}

struct UnlockKey {
    bytes: Zeroizing<Vec<u8>>,
    pending: bool,
}

async fn unlock_key(key: &str, create: bool) -> Result<UnlockKey, State> {
    let out = desktop_key(key, false)?
        .output()
        .await
        .map_err(|_| State::Error)?;
    let mut secret = Zeroizing::new(out.stdout);
    if !out.status.success() {
        // Never overwrite an inaccessible key for an existing private keyring.
        if !create || out.status.code() != Some(1) || !secret.is_empty() || !out.stderr.is_empty() {
            return Err(State::Error);
        }
        secret.extend(rand::thread_rng().sample_iter(&Alphanumeric).take(64));
    }
    if secret.len() != 64 || !secret.iter().all(u8::is_ascii_alphanumeric) {
        return Err(State::Error);
    }
    Ok(UnlockKey {
        bytes: secret,
        pending: !out.status.success(),
    })
}

impl UnlockKey {
    async fn persist(&self, item: &Account) -> Result<(), State> {
        if !self.pending {
            return Ok(());
        }
        timeout(STARTUP, async {
            let mut child = desktop_key(&item.key, true)?
                .spawn()
                .map_err(|_| State::Error)?;
            send_key(&mut child, &self.bytes).await?;
            if !child.wait().await.is_ok_and(|s| s.success()) {
                return Err(State::Error);
            }
            if unlock_key(&item.key, false).await?.bytes != self.bytes {
                return Err(State::Error);
            }
            Ok(())
        })
        .await
        .map_err(|_| State::Error)?
    }
}

pub(super) struct Session {
    // Drop order on cancellation: kill services, clean runtime, release lock.
    ring: Option<Child>,
    bus: Child,
    run: TempDir,
    home: PathBuf,
    address: String,
    _lock: File,
}

// Hold one profile lock across verification, staging and publication. Each
// session owns a duplicate of the same open file description, not a second
// lock. A cancelled attempt can never race with another login on this profile.
struct Profile {
    home: PathBuf,
    service: PathBuf,
    secret: UnlockKey,
    lock: File,
}

fn private_tree(path: &Path) -> Result<(), State> {
    private_dir(path)?;
    for child in [".config", ".cache", ".local/share", ".local/state", "tmp"] {
        private_dir(&path.join(child))?;
    }
    Ok(())
}

impl Profile {
    async fn acquire(item: &Account, provision: bool) -> Result<Self, State> {
        if !supported() {
            return Err(State::Unsupported);
        }
        let base = base()?;
        let dir = base.join(&item.key);
        let service = dir.join("secrets");
        let collection = service.join(COLLECTION);
        if !provision && !collection.try_exists().map_err(|_| State::Error)? {
            return Err(State::SignedOut);
        }
        private_dir(&base)?;
        private_dir(&dir)?;
        let lock = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .mode(0o600)
            .custom_flags(libc::O_NOFOLLOW)
            .open(dir.join("session.lock"))
            .map_err(|_| State::Error)?;
        lock.try_lock().map_err(|e| match e {
            fs::TryLockError::WouldBlock => State::Busy,
            _ => State::Error,
        })?;
        let home = dir.join("home");
        private_tree(&home)?;
        private_tree(&service)?;
        private_dir(&service.join(".local/share/keyrings"))?;
        if collection.is_symlink() || (collection.exists() && !collection.is_file()) {
            return Err(State::Error);
        }
        let create = provision && !collection.try_exists().map_err(|_| State::Error)?;
        let secret = timeout(STARTUP, unlock_key(&item.key, create))
            .await
            .map_err(|_| State::Error)??;
        Ok(Self {
            home,
            service,
            secret,
            lock,
        })
    }
}

impl Session {
    async fn open(item: &Account, provision: bool) -> Result<Self, State> {
        let profile = Profile::acquire(item, provision).await?;
        profile.secret.persist(item).await?;
        Self::connect(&profile, &profile.service, &profile.home).await
    }

    async fn connect(profile: &Profile, service: &Path, home: &Path) -> Result<Self, State> {
        let run = tempfile::Builder::new()
            .prefix("agt-")
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir_in("/tmp")
            .map_err(|_| State::Error)?;
        let address = format!("unix:path={}/bus", run.path().display());
        // Keep Unix socket paths short even with deeply nested user homes.
        private_dir(&run.path().join("agent"))?;
        let conf = run.path().join("session.conf");
        fs::write(&conf, POLICY).map_err(|_| State::Error)?;
        let mut bus_cmd = Command::new(BUS);
        private_env(&mut bus_cmd, service, run.path(), &address);
        let bus = bus_cmd
            .arg(format!("--config-file={}", conf.display()))
            .arg("--nofork")
            .arg(format!("--address={address}"))
            .arg("--print-address=1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| State::Error)?;
        let mut session = Self {
            ring: None,
            bus,
            run,
            home: home.to_owned(),
            address,
            _lock: profile.lock.try_clone().map_err(|_| State::Error)?,
        };
        timeout(STARTUP, session.start(service, &profile.secret.bytes))
            .await
            .map_err(|_| State::Error)??;
        Ok(session)
    }

    async fn start(&mut self, service: &Path, secret: &[u8]) -> Result<(), State> {
        let output = self.bus.stdout.take().ok_or(State::Error)?;
        let mut actual = String::new();
        BufReader::new(output)
            .read_line(&mut actual)
            .await
            .map_err(|_| State::Error)?;
        if actual.trim().split(',').next() != Some(&self.address) {
            return Err(State::Error);
        }
        let mut cmd = Command::new(RING);
        private_env(&mut cmd, service, self.run.path(), &self.address);
        let child = cmd
            .args([
                "--components=secrets",
                "--foreground",
                "--unlock",
                "--control-directory",
            ])
            .arg(self.run.path().join("control"))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| State::Error)?;
        let ring = self.ring.insert(child);
        send_key(ring, secret).await?;
        loop {
            if self.bus.try_wait().map_err(|_| State::Error)?.is_some()
                || ring.try_wait().map_err(|_| State::Error)?.is_some()
            {
                return Err(State::Error);
            }
            let mut probe = Command::new(SEND);
            private_env(&mut probe, service, self.run.path(), &self.address);
            let output = probe
                .args([
                    "--session",
                    "--print-reply",
                    "--reply-timeout=500",
                    "--dest=org.freedesktop.secrets",
                    "/org/freedesktop/secrets/collection/login",
                    "org.freedesktop.DBus.Properties.Get",
                    "string:org.freedesktop.Secret.Collection",
                    "string:Locked",
                ])
                .stdin(Stdio::null())
                .stderr(Stdio::null())
                .output()
                .await
                .map_err(|_| State::Error)?;
            if output.status.success()
                && String::from_utf8_lossy(&output.stdout)
                    .trim_end()
                    .ends_with("boolean false")
            {
                return Ok(());
            }
            sleep(Duration::from_millis(60)).await;
        }
    }

    pub fn command(&self, exe: &Path, workspace: Option<&Path>) -> Result<Command, State> {
        let mut cmd = super::native_command(exe).map_err(|_| State::Error)?;
        let tmp = self.run.path().join("agent");
        private_env(&mut cmd, &self.home, &tmp, &self.address);
        cmd.env("TMPDIR", &tmp);
        confinement::apply(&mut cmd, exe, &self.home, self.run.path(), workspace)
            .map_err(|_| State::Error)?;
        Ok(cmd)
    }

    async fn verify(&self, item: &Account, exe: &Path) -> Result<(), State> {
        let identity = super::command_identity(self.command(exe, None)?).await?;
        if identity != item.identity {
            return Err(State::Mismatch);
        }
        Ok(())
    }

    async fn store_verified(&self, grant: &grant::Verified) -> Result<(), State> {
        let mut cmd = Command::new(SECRET);
        private_env(&mut cmd, &self.home, self.run.path(), &self.address);
        let mut child = cmd
            .args([
                "store",
                "--collection=/org/freedesktop/secrets/collection/login",
                "--label=Antigravity CLI",
            ])
            .args(crate::modules::integration::agy_keyring_attributes(
                grant.unified,
            ))
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| State::Error)?;
        send_key(&mut child, grant.payload.as_bytes()).await?;
        if !child.wait().await.is_ok_and(|s| s.success()) {
            return Err(State::Error);
        }
        Ok(())
    }

    pub async fn verified(item: &Account, exe: &Path) -> Result<Self, State> {
        let session = Self::open(item, false).await?;
        if let Err(e) = session.verify(item, exe).await {
            session.close().await;
            return Err(e);
        }
        Ok(session)
    }

    // A simultaneous manual login check may briefly own the same instance.
    // A task waits for that check, without ever borrowing a different login.
    pub async fn for_task(item: &Account, exe: &Path) -> Result<Self, State> {
        let until = tokio::time::Instant::now() + STARTUP;
        loop {
            match Self::verified(item, exe).await {
                Err(State::Busy) if tokio::time::Instant::now() < until => {
                    sleep(Duration::from_millis(100)).await
                }
                result => return result,
            }
        }
    }

    pub async fn close(mut self) {
        for child in self.ring.iter_mut().chain(std::iter::once(&mut self.bus)) {
            let _ = child.start_kill();
            let _ = timeout(Duration::from_secs(2), child.wait()).await;
        }
    }
}

pub(super) async fn initialize(item: &Account, exe: &Path) -> Result<Source, State> {
    let profile = Profile::acquire(item, true).await?;
    let destination = profile.service.join(COLLECTION);
    let has_collection = destination.try_exists().map_err(|_| State::Error)?;
    if has_collection {
        let existing = Session::connect(&profile, &profile.service, &profile.home).await?;
        let current = existing.verify(item, exe).await;
        existing.close().await;
        match current {
            Ok(()) => {
                profiles::account(&item.id, Some(&item.key))?;
                return Ok(Source::Existing);
            }
            Err(State::SignedOut) => (),
            Err(e) => return Err(e),
        }
    }
    let grant = timeout(Duration::from_secs(30), grant::confirm(item))
        .await
        .map_err(|_| State::Error)??;

    // Work only in a short-lived, separate Secret Service on the same volume.
    // Preserve unrelated items in the encrypted collection. Never copy the
    // desktop keyring, write an AGY fallback file or change the active account.
    let stage = tempfile::Builder::new()
        .prefix(".enroll-")
        .permissions(fs::Permissions::from_mode(0o700))
        .tempdir_in(&profile.service)
        .map_err(|_| State::Error)?;
    let service = stage.path().join("secrets");
    let home = stage.path().join("home");
    private_tree(&service)?;
    private_tree(&home)?;
    private_dir(&service.join(".local/share/keyrings"))?;
    let staged = service.join(COLLECTION);
    if has_collection {
        if !destination.is_file() || destination.is_symlink() {
            return Err(State::Error);
        }
        fs::copy(&destination, &staged).map_err(|_| State::Error)?;
    }
    // The CLI resolves its keyring slot from the marker in its private HOME.
    // Verify that exact pair in staging. Never modify the desktop marker.
    let marker = |path: &Path| path.join(".gemini/antigravity-unified-session");
    if grant.unified {
        private_dir(&home.join(".gemini"))?;
        fs::write(marker(&home), b"").map_err(|_| State::Error)?;
    }
    let writer = Session::connect(&profile, &service, &home).await?;
    let write = timeout(STARTUP, writer.store_verified(&grant)).await;
    writer.close().await;
    write.map_err(|_| State::Error)??;

    // A fresh Secret Service and empty CLI home verify persistence, not just
    // the writer's in-memory view. No await between the last check and rename.
    let verify = Session::connect(&profile, &service, &home).await?;
    let result = verify.verify(item, exe).await;
    verify.close().await;
    result?;
    if !staged.is_file() || staged.is_symlink() {
        return Err(State::Error);
    }
    fs::set_permissions(&staged, fs::Permissions::from_mode(0o600)).map_err(|_| State::Error)?;
    if profile.secret.pending {
        grant.recheck(item)?;
        profile.secret.persist(item).await?;
    }
    let live_marker = marker(&profile.home);
    private_dir(&profile.home.join(".gemini"))?;
    let previous = match fs::symlink_metadata(&live_marker) {
        Ok(m) if m.is_file() => true,
        Err(e) if e.kind() == io::ErrorKind::NotFound => false,
        _ => return Err(State::Error),
    };
    let version = grant.recheck(item)?;
    let set_marker = |active| {
        if active {
            fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&live_marker)
                .map(|_| ())
        } else {
            fs::remove_file(&live_marker)
        }
    };
    if previous != grant.unified {
        set_marker(grant.unified).map_err(|_| State::Error)?;
    }
    version.publish(&staged, &destination).map_err(|error| {
        if previous != grant.unified && set_marker(previous).is_err() {
            return State::Error;
        }
        if error.kind() == io::ErrorKind::WouldBlock {
            State::Busy
        } else {
            State::Error
        }
    })?;
    Ok(Source::Manager)
}

pub(super) async fn login(item: &Account, action: &str) -> Result<(), String> {
    let exe = crate::modules::cli_handler::official_agy_path()?;
    let interrupted = super::shutdown_signal();
    tokio::pin!(interrupted);
    let session = tokio::select! {
        _=&mut interrupted=>return Err("AGY sign-in interrupted".into()),
        result=Session::open(item,action=="login")=>result.map_err(State::message)?,
    };
    let run = async {
        if action != "--status" {
            let mut cmd = session.command(&exe, None).map_err(State::message)?;
            if action == "--logout" {
                cmd.arg("logout");
            } else {
                cmd.args(["login", "--no-browser"]);
            }
            // Only the official CLI talks to the terminal. No authorization
            // code is copied to the manager, task history or the gateway.
            let status = timeout(Duration::from_secs(900), cmd.status())
                .await
                .map_err(|_| "AGY sign-in timed out")?
                .map_err(super::db::msg)?;
            if !status.success() {
                return Err("Official AGY login command failed".to_owned());
            }
            if action == "--logout" {
                return Ok(());
            }
        }
        session
            .verify(item, &exe)
            .await
            .map_err(|e| e.message().to_owned())
    };
    let result = tokio::select! {
        _=&mut interrupted=>Err("AGY sign-in interrupted".to_owned()),
        result=run=>result,
    };
    session.close().await;
    result?;
    println!(
        "{}",
        if action == "--logout" {
            "Isolated AGY signed out."
        } else {
            "Isolated AGY account verified."
        }
    );
    Ok(())
}
