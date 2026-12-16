//! Linux Landlock policy for an isolated AGY child and its descendants.
//! This controls file contents and execution. It does not hide stat metadata,
//! isolate network traffic or replace a private login and session bus.
use std::{
    fs::{File, OpenOptions},
    io,
    mem::size_of,
    os::{
        fd::{AsRawFd, FromRawFd, OwnedFd},
        unix::fs::{MetadataExt, OpenOptionsExt},
    },
    path::Path,
};
use tokio::process::Command;

// Linux UAPI, include/uapi/linux/landlock.h. Handle *all* filesystem
// operations through ABI 3, including cross-directory moves and truncation.
const CREATE_RULESET_VERSION: u32 = 1;
const RULE_PATH_BENEATH: u32 = 1;
const EXECUTE: u64 = 1;
const WRITE: u64 = 1 << 1;
const READ: u64 = 1 << 2;
const READ_TREE: u64 = READ | (1 << 3);
const MAKE_CHAR: u64 = 1 << 6;
const MAKE_BLOCK: u64 = 1 << 11;
const TRUNCATE: u64 = 1 << 14;
const FS_V3: u64 = (TRUNCATE << 1) - 1;
const IOCTL_DEV: u64 = 1 << 15;
const RESOLVE_UNIX: u64 = 1 << 16;
const SCOPE_ABSTRACT_UNIX_SOCKET: u64 = 1;
const SCOPE_SIGNAL: u64 = 1 << 1;

#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
    scoped: u64,
}

#[repr(C, packed)]
struct PathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

fn abi_version() -> io::Result<libc::c_long> {
    // SAFETY: LANDLOCK_CREATE_RULESET_VERSION takes no input buffer.
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<RulesetAttr>(),
            0usize,
            CREATE_RULESET_VERSION,
        )
    };
    match abi {
        -1 => Err(io::Error::last_os_error()),
        0..=2 => Err(io::Error::new(
            io::ErrorKind::Unsupported,
            "Landlock ABI 3 or newer required",
        )),
        _ => Ok(abi),
    }
}

pub(super) fn supported() -> bool {
    abi_version().is_ok()
}

fn ruleset(abi: libc::c_long) -> io::Result<OwnedFd> {
    let mut attr = RulesetAttr {
        handled_access_fs: FS_V3,
        handled_access_net: 0,
        scoped: 0,
    };
    if abi >= 5 {
        attr.handled_access_fs |= IOCTL_DEV;
    }
    if abi >= 6 {
        attr.scoped = SCOPE_ABSTRACT_UNIX_SOCKET | SCOPE_SIGNAL;
    }
    if abi >= 9 {
        attr.handled_access_fs |= RESOLVE_UNIX;
    }
    let len = if abi >= 6 {
        size_of::<RulesetAttr>()
    } else {
        size_of::<u64>()
    };
    // SAFETY: only pass the fields understood by this ABI. A successful
    // create_ruleset returns a fresh close-on-exec descriptor.
    let fd = unsafe { libc::syscall(libc::SYS_landlock_create_ruleset, &attr, len, 0u32) };
    if fd < 0 {
        return Err(io::Error::last_os_error());
    }
    // SAFETY: ownership of the new descriptor transfers exactly once.
    Ok(unsafe { OwnedFd::from_raw_fd(fd as i32) })
}

fn allow(rules: &OwnedFd, file: File, access: u64) -> io::Result<()> {
    let attr = PathBeneathAttr {
        allowed_access: access,
        parent_fd: file.as_raw_fd(),
    };
    // SAFETY: LANDLOCK_RULE_PATH_BENEATH takes a packed attribute. Both
    // descriptors stay live until the kernel has pinned the object.
    let rc = unsafe {
        libc::syscall(
            libc::SYS_landlock_add_rule,
            rules.as_raw_fd(),
            RULE_PATH_BENEATH,
            &attr,
            0u32,
        )
    };
    if rc < 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

// Open first, then check the actual pinned object. A directory swapped for
// a symlink between the queue's validation and this call must never gain a rule.
fn pin(path: &Path, directory: bool) -> io::Result<File> {
    let file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH | libc::O_NOFOLLOW)
        .open(path)?;
    let meta = file.metadata()?;
    if (directory && !meta.is_dir())
        || (!directory && !meta.is_file())
        || path.parent().is_none()
        || std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd()))? != path
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "AGY isolation path changed",
        ));
    }
    Ok(file)
}

// Distro-specific system files may be absent. Any other error, including
// failure to add an existing object to the ruleset, must stop the launch.
fn system_path(rules: &OwnedFd, path: &str, access: u64) -> io::Result<()> {
    match OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_PATH)
        .open(path)
    {
        Ok(file) => allow(rules, file, access),
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(e),
    }
}

pub(super) fn apply(
    cmd: &mut Command,
    exe: &Path,
    home: &Path,
    runtime: &Path,
    workspace: Option<&Path>,
) -> io::Result<()> {
    let abi = abi_version()?;
    let rules = ruleset(abi)?;
    let home_dir = pin(home, true)?;
    let meta = home_dir.metadata()?;
    // SAFETY: geteuid has no arguments or memory preconditions.
    let uid = unsafe { libc::geteuid() };
    if meta.mode() & 0o777 != 0o700
        || meta.uid() != uid
        || cmd.as_std().get_program() != exe
        || exe.starts_with(home)
        || workspace
            .is_some_and(|w| w.starts_with(home) || home.starts_with(w) || exe.starts_with(w))
    {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "AGY requires a private 0700 home separate from its workspace and executable",
        ));
    }
    let home_access = FS_V3 & !(EXECUTE | MAKE_CHAR | MAKE_BLOCK);
    allow(
        &rules,
        home_dir,
        home_access | if abi >= 9 { RESOLVE_UNIX } else { 0 },
    )?;
    // Only the per-invocation D-Bus socket needs to be reachable here.
    // The daemon's encrypted collection lives outside the AGY home.
    if abi >= 9 {
        allow(&rules, pin(runtime, true)?, RESOLVE_UNIX)?;
    }
    allow(&rules, pin(&runtime.join("agent"), true)?, home_access)?;
    if let Some(path) = workspace {
        allow(&rules, pin(path, true)?, READ_TREE)?;
    }
    allow(&rules, pin(exe, false)?, READ | EXECUTE)?;
    // A dynamically linked ELF also requires EXECUTE on its interpreter.
    // Grant the individual system loader, never a library directory.
    #[cfg(target_arch = "x86_64")]
    system_path(&rules, "/lib64/ld-linux-x86-64.so.2", READ | EXECUTE)?;
    #[cfg(target_arch = "aarch64")]
    system_path(&rules, "/lib/ld-linux-aarch64.so.1", READ | EXECUTE)?;
    for path in [
        "/usr",
        "/lib",
        "/lib64",
        "/etc/ssl/certs",
        "/etc/pki/tls/certs",
        "/etc/pki/ca-trust/extracted",
    ] {
        system_path(&rules, path, READ_TREE)?;
    }
    for path in [
        "/etc/ld.so.cache",
        "/etc/nsswitch.conf",
        "/etc/hosts",
        "/etc/host.conf",
        "/etc/gai.conf",
        "/etc/resolv.conf",
        "/etc/localtime",
        "/etc/timezone",
        "/etc/ssl/openssl.cnf",
        "/dev/urandom",
        "/dev/random",
    ] {
        system_path(&rules, path, READ)?;
    }
    system_path(&rules, "/dev/null", READ | WRITE | TRUNCATE)?;
    system_path(
        &rules,
        "/dev/tty",
        READ | WRITE | if abi >= 5 { IOCTL_DEV } else { 0 },
    )?;

    // SAFETY: pre_exec runs after fork. No allocations, locks, logging or
    // filesystem setup here. OwnedFd stays alive in the Command's closure.
    // Mark inherited non-stdio FDs close-on-exec: Landlock cannot revoke them.
    unsafe {
        cmd.pre_exec(move || {
            if libc::syscall(
                libc::SYS_close_range,
                3u32,
                u32::MAX,
                libc::CLOSE_RANGE_CLOEXEC,
            ) < 0
                || libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1usize, 0usize, 0usize, 0usize) < 0
                || libc::syscall(libc::SYS_landlock_restrict_self, rules.as_raw_fd(), 0u32) < 0
            {
                return Err(io::Error::last_os_error());
            }
            Ok(())
        });
    }
    Ok(())
}
