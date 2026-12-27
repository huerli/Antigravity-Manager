//! Explicit local enrollment only. Neither task submission, restoration, login
//! checks nor the MCP surface can create an instance from a manager grant.
use super::{
    db,
    profiles::{self, Account, State},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    account_id: String,
    binding: String,
}

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Source {
    Existing,
    Manager,
}

#[derive(Serialize)]
struct Report {
    status: State,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<Source>,
}

async fn initialize(id: &str, binding: &str) -> Report {
    let result = match profiles::account(id, Some(binding)) {
        Ok(item) => run(&item).await,
        Err(state) => Err(state),
    };
    match result {
        Ok(source) => Report {
            status: State::Ready,
            source: Some(source),
        },
        Err(status) => Report {
            status,
            source: None,
        },
    }
}

#[cfg(target_os = "linux")]
async fn run(item: &Account) -> Result<Source, State> {
    let exe = crate::modules::cli_handler::official_agy_path().map_err(|_| State::Error)?;
    tokio::time::timeout(
        std::time::Duration::from_secs(65),
        super::linux::initialize(item, &exe),
    )
    .await
    .map_err(|_| State::Error)?
}

#[cfg(not(target_os = "linux"))]
async fn run(_: &Account) -> Result<Source, State> {
    Err(State::Unsupported)
}

pub(super) async fn desktop(args: Value) -> Result<Value, String> {
    let req: Request = serde_json::from_value(args).map_err(|_| "Choose a listed AGY account")?;
    Ok(json!(initialize(&req.account_id, &req.binding).await))
}

pub(super) async fn cli(target: Option<&str>) -> Result<(), String> {
    if !profiles::supported() {
        return Err(State::Unsupported.message().into());
    }
    let _owner = db::lock(&db::directory()?)?;
    let accounts = match target {
        Some(id) => vec![profiles::account(id, None).map_err(State::message)?],
        None => profiles::eligible()?,
    };
    let mut results = Vec::new();
    let (mut existing, mut reused) = (0usize, 0usize);
    for item in accounts.iter().take(profiles::LIMIT) {
        let report = initialize(&item.id, &item.key).await;
        match report.source {
            Some(Source::Existing) => existing += 1,
            Some(Source::Manager) => reused += 1,
            None => (),
        }
        let mut row = json!(report);
        row["instance"] = json!(item.suggested_name());
        results.push(row);
    }
    println!(
        "{}",
        json!({
            "total":accounts.len(), "ready":existing+reused,
            "existing":existing, "reused":reused, "skipped":accounts.len()-results.len(),
            "results":results
        })
    );
    if results.len() != accounts.len() || existing + reused != accounts.len() {
        return Err("Some AGY instances are not ready. Check the per-instance results.".into());
    }
    Ok(())
}

#[cfg(target_os = "linux")]
pub(super) mod grant {
    use super::{profiles, Account, State};
    use crate::modules::{account, integration, oauth};
    use sha2::{Digest, Sha256};
    use zeroize::{Zeroize, Zeroizing};

    // Keep manager tokens out of scheduler state, error strings, logs and IPC.
    struct Snapshot(crate::models::Account);

    impl Drop for Snapshot {
        fn drop(&mut self) {
            self.0.token.access_token.zeroize();
            self.0.token.refresh_token.zeroize();
            self.0.token.id_token.zeroize();
            if let Some(channels) = &mut self.0.token.channel_tokens {
                for grant in channels.values_mut() {
                    grant.access_token.zeroize();
                    grant.refresh_token.zeroize();
                    grant.id_token.zeroize();
                }
            }
        }
    }

    fn snapshot(item: &Account) -> Result<(Snapshot, account::EnrollmentVersion), State> {
        let (data, version) = account::enrollment_snapshot(&item.id).ok_or(State::Missing)?;
        let data = Snapshot(data);
        profiles::account(&item.id, Some(&item.key))?;
        let row = &data.0;
        if row.id != item.id
            || profiles::fingerprint(&row.email) != item.identity
            || row
                .token
                .email
                .as_deref()
                .is_some_and(|s| !s.trim().is_empty() && profiles::fingerprint(s) != item.identity)
        {
            return Err(State::Mismatch);
        }
        if account::is_account_hard_blocked(row, chrono::Utc::now().timestamp()) {
            return Err(State::Disabled);
        }
        Ok((data, version))
    }

    pub(in crate::agy) struct Verified {
        pub(in crate::agy) payload: Zeroizing<String>,
        pub(in crate::agy) unified: bool,
        // Memory-only guard against replacing or withdrawing the authorization
        // between network verification and the atomic keyring commit.
        revision: [u8; 32],
    }

    fn revision(row: &crate::models::Account) -> [u8; 32] {
        Sha256::new()
            .chain_update(row.token.oauth_client_key.as_deref().unwrap_or_default())
            .chain_update([0])
            .chain_update(row.token.refresh_token.as_bytes())
            .finalize()
            .into()
    }

    impl Verified {
        pub(in crate::agy) fn recheck(
            &self,
            item: &Account,
        ) -> Result<account::EnrollmentVersion, State> {
            let (data, version) = snapshot(item)?;
            if revision(&data.0) != self.revision {
                return Err(State::Mismatch);
            }
            Ok(version)
        }
    }

    pub(in crate::agy) async fn confirm(item: &Account) -> Result<Verified, State> {
        let (mut source, _) = snapshot(item)?;
        let row = &mut source.0;
        let mut fresh = oauth::confirm_agy_grant(row)
            .await
            .map_err(|_| State::Error)?
            .ok_or(State::SignedOut)?;
        let access = Zeroizing::new(fresh.access_token);
        let id_token = Zeroizing::new(fresh.id_token.take());
        let updated = Zeroizing::new(fresh.refresh_token.take());
        if access.is_empty()
            || fresh.expires_in <= 0
            || updated
                .as_deref()
                .is_some_and(|next| next != row.token.refresh_token)
        {
            return Err(State::SignedOut);
        }
        // A manager label and an AGY status string are not proof that a grant
        // belongs to that account. Check the freshly renewed grant at Google.
        let identity = oauth::get_user_info(&access, Some(&item.id))
            .await
            .map_err(|_| State::Error)?;
        if !identity.verified_email || profiles::fingerprint(&identity.email) != item.identity {
            return Err(State::Mismatch);
        }
        row.token.access_token.zeroize();
        row.token.access_token = access.to_string();
        row.token.id_token.zeroize();
        row.token.id_token = (*id_token).clone();
        row.token.expires_in = fresh.expires_in;
        row.token.expiry_timestamp = chrono::Utc::now()
            .timestamp()
            .checked_add(fresh.expires_in)
            .ok_or(State::Error)?;
        row.email = identity.email;
        let payload = Zeroizing::new(integration::keyring_payload(row).map_err(|_| State::Error)?);
        Ok(Verified {
            payload,
            unified: integration::is_unified_grant(&row.token),
            revision: revision(row),
        })
    }
}
