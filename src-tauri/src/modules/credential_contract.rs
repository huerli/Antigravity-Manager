//! Shared contract for account track headers, OAuth channel keys, and platform
//! keyring encoding/collection rules.
//!
//! Centralizing these pure rules avoids drift between the quota/probe path,
//! proxy egress path, and platform keyring read/write paths (#4357, #4364).

/// Canonical project ID assigned to consumer Google AI accounts.
pub const CONSUMER_PROJECT_ID: &str = "aicode-consumers";

/// HTTP header selecting the upstream account track.
pub const ACCOUNT_TRACK_HEADER: &str = "X-Aicode-Account-Track";

/// Lowercase header name for `http::HeaderName::from_static`.
pub const ACCOUNT_TRACK_HEADER_LOWER: &str = "x-aicode-account-track";

/// Header value for consumer-track accounts (`aicode-consumers`).
pub const ACCOUNT_TRACK_CONSUMER: &str = "consumer";

/// Prefix used by Go/macOS keyring entries wrapping UTF-8 JSON payloads.
pub const GO_KEYRING_BASE64_PREFIX: &str = "go-keyring-base64:";

/// Secret Service collection path required by `agy` CLI on Linux GNOME Keyring.
pub const LINUX_LOGIN_COLLECTION: &str = "/org/freedesktop/secrets/collection/login";

/// Returns `true` when `project_id` represents the consumer account track.
pub fn is_consumer_project(project_id: Option<&str>) -> bool {
    project_id == Some(CONSUMER_PROJECT_ID)
}

/// Returns `true` for consumer Google accounts (Gmail/Googlemail or blank/unknown).
pub fn is_consumer_email(email: &str) -> bool {
    let normalized = email.trim().to_ascii_lowercase();
    normalized.is_empty()
        || normalized.ends_with("@gmail.com")
        || normalized.ends_with("@googlemail.com")
}

/// Returns the consumer fallback project ID for consumer accounts, and `None`
/// for enterprise/Workspace accounts that must resolve their own project.
pub fn fallback_project_id_for_email(email: Option<&str>) -> Option<&'static str> {
    let is_consumer = match email {
        Some(email) => is_consumer_email(email),
        None => true,
    };
    is_consumer.then_some(CONSUMER_PROJECT_ID)
}

/// Returns the required `X-Aicode-Account-Track` header value for a project ID,
/// or `None` when the header must be omitted (e.g., enterprise/GCP accounts).
pub fn account_track_header_value(project_id: Option<&str>) -> Option<&'static str> {
    if is_consumer_project(project_id) {
        Some(ACCOUNT_TRACK_CONSUMER)
    } else {
        None
    }
}

/// Returns `true` when `project_id` is a custom/enterprise GCP project that
/// should be forwarded as `x-goog-user-project` on content requests.
pub fn is_custom_gcp_project(project_id: Option<&str>) -> bool {
    matches!(
        project_id,
        Some(p)
            if !p.is_empty()
                && p != CONSUMER_PROJECT_ID
                && p != "test-project"
                && p != "project-id"
    )
}

/// Encodes a JSON credential payload for platform keyring storage.
///
/// macOS wraps payloads in `go-keyring-base64:<std-b64>`; Windows and Linux
/// store raw UTF-8 JSON.
pub fn encode_keyring_payload(json: &str, use_go_keyring_wrapper: bool) -> String {
    if use_go_keyring_wrapper {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        format!("{GO_KEYRING_BASE64_PREFIX}{}", STANDARD.encode(json))
    } else {
        json.to_owned()
    }
}

/// Decodes a platform keyring payload, stripping `go-keyring-base64:` when
/// present (including historical wrapped entries read on non-macOS hosts).
/// Returns `(decoded_utf8_json, was_wrapped)`.
pub fn decode_keyring_payload(raw: &str) -> Result<(String, bool), String> {
    let trimmed = raw.trim();
    if let Some(encoded) = trimmed.strip_prefix(GO_KEYRING_BASE64_PREFIX) {
        use base64::{engine::general_purpose::STANDARD, Engine as _};
        let bytes = STANDARD
            .decode(encoded.trim())
            .map_err(|e| format!("Failed to decode keyring base64: {e}"))?;
        let text = String::from_utf8(bytes)
            .map_err(|e| format!("Keyring payload is not valid UTF-8: {e}"))?;
        Ok((text, true))
    } else {
        Ok((trimmed.to_owned(), false))
    }
}

/// Builds `secret-tool store` arguments for either the `login` collection or
/// the default collection.
pub fn linux_secret_tool_store_args(
    collection: Option<&str>,
    login_label: &str,
    default_label: &str,
    attributes: &[&str],
) -> Vec<String> {
    let mut args = vec!["store".to_string()];
    if let Some(col) = collection {
        args.push(format!("--collection={col}"));
        args.push(format!("--label={login_label}"));
    } else {
        args.push(format!("--label={default_label}"));
    }
    args.extend(attributes.iter().map(|s| (*s).to_string()));
    args
}

/// Builds `secret-tool lookup` arguments.
///
/// `libsecret-tools`'s `secret-tool lookup` does not accept `-c`/`--collection`
/// (only `store` and `lock` support it); passing it fails with exit code 2
/// ("Unknown option").
pub fn linux_secret_tool_lookup_args(attributes: &[&str]) -> Vec<String> {
    let mut args = vec!["lookup".to_string()];
    args.extend(attributes.iter().map(|s| (*s).to_string()));
    args
}
