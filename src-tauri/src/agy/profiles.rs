//! Discovery, scheduling and login checks use only the manager index. Explicit
//! enrollment is separate. Storage follows the identity, never the local alias.
use super::{db::Store, mcp, queue, Settings, TaskRequest};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

pub(super) const LIMIT: usize = 128;

#[derive(Clone, Serialize, Deserialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub(super) struct Instance {
    pub name: String,
    pub account_id: String,
    #[serde(default)]
    pub project: String,
}

#[derive(Clone, Copy, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum State {
    #[default]
    Unchecked,
    Ready,
    SignedOut,
    Mismatch,
    Busy,
    Missing,
    Disabled,
    Unsupported,
    Error,
}
impl State {
    pub fn message(self) -> &'static str {
        match self {
            Self::Missing => "AGY account missing from the manager",
            Self::Disabled => "AGY account disabled in the manager",
            Self::SignedOut => "Sign in to this AGY instance and check its login",
            Self::Mismatch => "AGY instance identity mismatch. Check the original account and sign in again.",
            Self::Busy => "AGY instance is in use by another process",
            Self::Unsupported => "Isolated AGY requires Linux Landlock, D-Bus, GNOME Keyring and secret-tool",
            _ => "Unable to verify the AGY instance. Check the CLI, private directories and desktop keyring.",
        }
    }
}

pub(super) fn supported() -> bool {
    #[cfg(target_os = "linux")]
    return super::linux::supported();
    #[cfg(not(target_os = "linux"))]
    false
}

pub(super) fn fingerprint(email: &str) -> String {
    format!("{:x}", Sha256::digest(email.trim().to_lowercase()))
}

pub(super) struct Account {
    pub id: String,
    label: String,
    pub identity: String,
    pub key: String,
    state: State,
}

impl Account {
    pub(super) fn suggested_name(&self) -> String {
        format!("agy-{}", &self.key[..8])
    }
}

fn index() -> Result<Vec<Account>, String> {
    let index = crate::modules::account::read_index_only()?;
    if index.version != "2.0" {
        return Err("Unsupported account index".into());
    }
    let mut accounts = Vec::new();
    let mut ids = HashSet::new();
    for item in index.accounts {
        let email = item.email.trim();
        let Some((local, domain)) = email.split_once('@') else {
            continue;
        };
        if local.is_empty()
            || domain.is_empty()
            || domain.contains('@')
            || email.chars().any(|c| c.is_whitespace() || c.is_control())
            || item.id.is_empty()
            || item.id.len() > 128
            || !item
                .id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
        {
            continue;
        }
        if !ids.insert(item.id.clone()) {
            return Err("Duplicate account ID in the manager".into());
        }
        let identity = fingerprint(email);
        let key = format!(
            "{:x}",
            Sha256::digest(format!("agy-instance-v1:{}:{identity}", item.id))
        );
        let len = local.chars().count();
        let suffix = if len >= 5 {
            local.chars().skip(len - 2).collect::<String>()
        } else {
            String::new()
        };
        let label = format!(
            "{}•••{suffix}@{}••• · {}",
            local.chars().next().unwrap(),
            domain.chars().next().unwrap(),
            &key[..8]
        );
        accounts.push(Account {
            id: item.id,
            label,
            key,
            identity,
            state: if item.disabled {
                State::Disabled
            } else {
                State::Unchecked
            },
        });
    }
    Ok(accounts)
}

pub(super) fn eligible() -> Result<Vec<Account>, String> {
    Ok(index()?
        .into_iter()
        .filter(|a| a.state != State::Disabled)
        .collect())
}

pub(super) fn catalog() -> Result<Value, String> {
    let cmd = super::quoted_executable()?;
    let accounts: Vec<_> = eligible()?
        .into_iter()
        .map(|a| {
            json!({"id":a.id,"label":a.label,"binding":a.key,"suggested_name":a.suggested_name(),
               "login_command":format!("{cmd} agy-login --account '{}'",a.id)})
        })
        .collect();
    Ok(json!({"supported":supported(),"accounts":accounts}))
}

pub(super) fn indexed(id: &str) -> Result<Account, State> {
    index()
        .map_err(|_| State::Error)?
        .into_iter()
        .find(|a| a.id == id)
        .ok_or(State::Missing)
}

pub(super) fn account(id: &str, key: Option<&str>) -> Result<Account, State> {
    let item = indexed(id)?;
    if key.is_some_and(|k| k != item.key) {
        return Err(State::Mismatch);
    }
    if item.state == State::Disabled {
        return Err(item.state);
    }
    Ok(item)
}

pub(super) async fn check(id: &str, key: Option<&str>) -> State {
    let item = match account(id, key) {
        Ok(item) => item,
        Err(state) => return state,
    };
    #[cfg(target_os = "linux")]
    {
        let Ok(exe) = crate::modules::cli_handler::official_agy_path() else {
            return State::Error;
        };
        match super::linux::Session::verified(&item, &exe).await {
            Ok(session) => {
                session.close().await;
                State::Ready
            }
            Err(state) => state,
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = item;
        State::Unsupported
    }
}

pub(super) fn validate(settings: &mut Settings) -> Result<(), String> {
    if settings.instances.is_empty() {
        return Ok(());
    }
    if settings.root.is_empty() || settings.instances.len() > LIMIT {
        return Err("Choose a workspace and at most 128 instances".into());
    }
    let root = Path::new(&settings.root);
    if settings.enabled && !supported() {
        return Err(State::Unsupported.message().into());
    }
    #[cfg(target_os = "linux")]
    super::linux::validate_root(root)?;
    let (mut names, mut ids, mut projects) = (HashSet::new(), HashSet::new(), HashSet::new());
    for item in &mut settings.instances {
        if !mcp::valid_instance_name(&item.name)
            || !names.insert(&item.name)
            || !ids.insert(&item.account_id)
        {
            return Err(
                "Use unique accounts and unique lowercase instance names (1–32 characters)".into(),
            );
        }
        if !item.project.is_empty() {
            item.project = queue::directory(&item.project, Some(root))?;
            if !projects.insert(&item.project) {
                return Err("A project can only be bound to one AGY instance".into());
            }
        }
    }
    Ok(())
}

// Legacy tasks are keyed by the verified CLI identity. Isolated tasks have a
// domain-separated owner, persisted with the configuration in one transaction.
#[derive(Clone, Default)]
pub(super) struct Owners {
    pub login: Option<String>,
    pub keys: HashMap<String, String>,
}
impl Owners {
    pub fn load(store: &Store) -> Result<Self, String> {
        let login = store
            .get("login")?
            .and_then(|v| v.as_str().map(str::to_owned));
        let keys = store
            .get("instance_keys")?
            .map(serde_json::from_value)
            .transpose()
            .map_err(super::db::msg)?
            .unwrap_or_default();
        Ok(Self { login, keys })
    }
    pub fn bind(settings: &Settings) -> Result<Self, String> {
        let records = index()?;
        let mut keys = HashMap::new();
        let mut identities = HashSet::new();
        for item in &settings.instances {
            let account = records
                .iter()
                .find(|a| a.id == item.account_id)
                .ok_or(State::Missing.message())?;
            if account.state == State::Disabled {
                return Err(State::Disabled.message().into());
            }
            if !identities.insert(&account.identity) {
                return Err("Duplicate AGY account identity".into());
            }
            keys.insert(item.name.clone(), account.key.clone());
        }
        Ok(Self { login: None, keys })
    }
    pub fn owner(&self, name: Option<&str>) -> Result<&str, String> {
        match name {
            Some(name) => self.keys.get(name).map(String::as_str),
            None => self.login.as_deref(),
        }
        .ok_or_else(|| "AGY instance is no longer configured".into())
    }
}

impl Settings {
    pub fn selected<'a>(&'a self, args: &Value) -> Result<Option<&'a str>, String> {
        if let Some(name) = args["instance"].as_str() {
            let item = self
                .instances
                .iter()
                .find(|i| i.name == name)
                .ok_or("Unknown AGY instance")?;
            return Ok(Some(&item.name));
        }
        Ok(self.instances.first().map(|i| i.name.as_str()))
    }

    pub fn route(&self, req: &mut TaskRequest) -> Result<(), String> {
        if self.instances.is_empty() {
            return if req.instance.is_none() {
                Ok(())
            } else {
                Err("AGY instances are not configured".into())
            };
        }
        let matched = self
            .instances
            .iter()
            .filter(|i| !i.project.is_empty() && Path::new(&req.workspace).starts_with(&i.project))
            .max_by_key(|i| i.project.len());
        let selected = match req.instance.as_deref() {
            Some(name) => {
                let item = self
                    .instances
                    .iter()
                    .find(|i| i.name == name)
                    .ok_or("Unknown AGY instance")?;
                if matched.is_some_and(|bound| bound.name != item.name) {
                    return Err("Workspace is bound to another AGY instance".into());
                }
                item
            }
            None => matched
                .or_else(|| (self.instances.len() == 1).then(|| &self.instances[0]))
                .ok_or("Choose an AGY instance explicitly or bind this project")?,
        };
        req.instance = Some(selected.name.clone());
        Ok(())
    }
}
