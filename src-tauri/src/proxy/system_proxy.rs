//! Cross-platform OS system proxy detection.
//!
//! Detects proxy settings from environment variables and OS-level GUI settings
//! (macOS `scutil --proxy`, Windows Registry `Internet Settings`, Linux GNOME `gsettings`)
//! so the gateway can inherit system proxies without requiring TUN mode.

use crate::proxy::config::{normalize_proxy_url, UpstreamProxyConfig};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SystemProxyInfo {
    pub url: String,
    pub source: &'static str,
}

/// Detect the active system proxy from environment variables or OS settings.
pub fn detect_system_proxy() -> Option<SystemProxyInfo> {
    if let Some(env_proxy) = detect_env_proxy() {
        return Some(env_proxy);
    }

    #[cfg(target_os = "macos")]
    {
        if let Some(macos_proxy) = detect_macos_system_proxy() {
            return Some(macos_proxy);
        }
    }

    #[cfg(target_os = "windows")]
    {
        if let Some(win_proxy) = detect_windows_system_proxy() {
            return Some(win_proxy);
        }
    }

    #[cfg(target_os = "linux")]
    {
        if let Some(linux_proxy) = detect_linux_system_proxy() {
            return Some(linux_proxy);
        }
    }

    None
}

/// Resolve the effective upstream proxy URL given `UpstreamProxyConfig`.
///
/// Priority:
/// 1. Explicit `upstream_proxy.enabled && !upstream_proxy.url.is_empty()`
/// 2. OS / environment system proxy when `use_system_proxy` is enabled (defaults to `true`)
pub fn resolve_effective_upstream_proxy_url(
    config: Option<&UpstreamProxyConfig>,
) -> Option<String> {
    if let Some(cfg) = config {
        if cfg.enabled && !cfg.url.trim().is_empty() {
            return Some(normalize_proxy_url(&cfg.url));
        }
        if !cfg.use_system_proxy {
            return None;
        }
    }

    detect_system_proxy().map(|info| normalize_proxy_url(&info.url))
}

fn detect_env_proxy() -> Option<SystemProxyInfo> {
    const ENV_KEYS: &[(&str, &str)] = &[
        ("HTTPS_PROXY", "env:HTTPS_PROXY"),
        ("https_proxy", "env:https_proxy"),
        ("HTTP_PROXY", "env:HTTP_PROXY"),
        ("http_proxy", "env:http_proxy"),
        ("ALL_PROXY", "env:ALL_PROXY"),
        ("all_proxy", "env:all_proxy"),
    ];

    for &(key, source) in ENV_KEYS {
        if let Ok(val) = std::env::var(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                return Some(SystemProxyInfo {
                    url: normalize_proxy_url(trimmed),
                    source,
                });
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn detect_macos_system_proxy() -> Option<SystemProxyInfo> {
    let output = crate::modules::wsl_sync::run_command_bounded(
        std::process::Command::new("scutil").arg("--proxy"),
        None,
        std::time::Duration::from_millis(900),
    )
    .ok()?;
    if !output.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_scutil_proxy_output(&stdout)
}

#[cfg(any(target_os = "macos", test))]
fn parse_scutil_proxy_output(output: &str) -> Option<SystemProxyInfo> {
    let mut http_enable = false;
    let mut http_host: Option<String> = None;
    let mut http_port: Option<String> = None;

    let mut https_enable = false;
    let mut https_host: Option<String> = None;
    let mut https_port: Option<String> = None;

    let mut socks_enable = false;
    let mut socks_host: Option<String> = None;
    let mut socks_port: Option<String> = None;

    for line in output.lines() {
        let line = line.trim();
        let Some((key, val)) = line.split_once(':') else {
            continue;
        };
        let key = key.trim();
        let val = val.trim();
        match key {
            "HTTPEnable" => http_enable = val == "1",
            "HTTPProxy" => http_host = Some(val.to_string()),
            "HTTPPort" => http_port = Some(val.to_string()),
            "HTTPSEnable" => https_enable = val == "1",
            "HTTPSProxy" => https_host = Some(val.to_string()),
            "HTTPSPort" => https_port = Some(val.to_string()),
            "SOCKSEnable" => socks_enable = val == "1",
            "SOCKSProxy" => socks_host = Some(val.to_string()),
            "SOCKSPort" => socks_port = Some(val.to_string()),
            _ => {}
        }
    }

    if https_enable {
        if let (Some(host), Some(port)) = (https_host.as_deref(), https_port.as_deref()) {
            if !host.is_empty() && !port.is_empty() {
                return Some(SystemProxyInfo {
                    url: format!("http://{}:{}", host, port),
                    source: "macos:scutil:https",
                });
            }
        }
    }

    if http_enable {
        if let (Some(host), Some(port)) = (http_host.as_deref(), http_port.as_deref()) {
            if !host.is_empty() && !port.is_empty() {
                return Some(SystemProxyInfo {
                    url: format!("http://{}:{}", host, port),
                    source: "macos:scutil:http",
                });
            }
        }
    }

    if socks_enable {
        if let (Some(host), Some(port)) = (socks_host.as_deref(), socks_port.as_deref()) {
            if !host.is_empty() && !port.is_empty() {
                return Some(SystemProxyInfo {
                    url: format!("socks5h://{}:{}", host, port),
                    source: "macos:scutil:socks",
                });
            }
        }
    }

    None
}

#[cfg(target_os = "windows")]
fn detect_windows_system_proxy() -> Option<SystemProxyInfo> {
    use std::os::windows::process::CommandExt;
    const CREATE_NO_WINDOW: u32 = 0x08000000;

    let key = r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings";
    let enable_out = crate::modules::wsl_sync::run_command_bounded(
        std::process::Command::new("reg")
            .args(["query", key, "/v", "ProxyEnable"])
            .creation_flags(CREATE_NO_WINDOW),
        None,
        std::time::Duration::from_millis(900),
    )
    .ok()?;
    if !enable_out.status.success() {
        return None;
    }
    let enable_str = String::from_utf8_lossy(&enable_out.stdout);
    let enabled = enable_str.lines().any(|l| {
        l.contains("ProxyEnable") && (l.trim_end().ends_with("0x1") || l.trim_end().ends_with(" 1"))
    });
    if !enabled {
        return None;
    }

    let server_out = crate::modules::wsl_sync::run_command_bounded(
        std::process::Command::new("reg")
            .args(["query", key, "/v", "ProxyServer"])
            .creation_flags(CREATE_NO_WINDOW),
        None,
        std::time::Duration::from_millis(900),
    )
    .ok()?;
    if !server_out.status.success() {
        return None;
    }
    let server_str = String::from_utf8_lossy(&server_out.stdout);
    for line in server_str.lines() {
        if line.contains("ProxyServer") {
            if let Some(raw) = line.split_whitespace().last() {
                return parse_windows_proxy_server(raw);
            }
        }
    }
    None
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_proxy_server(raw: &str) -> Option<SystemProxyInfo> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    if !trimmed.contains('=') {
        return Some(SystemProxyInfo {
            url: normalize_proxy_url(trimmed),
            source: "windows:registry",
        });
    }

    let mut https_val = None;
    let mut http_val = None;
    let mut socks_val = None;

    for part in trimmed.split(';') {
        let Some((scheme, addr)) = part.split_once('=') else {
            continue;
        };
        let addr = addr.trim();
        if addr.is_empty() {
            continue;
        }
        match scheme.trim().to_ascii_lowercase().as_str() {
            "https" => https_val = Some(format!("http://{}", addr.trim_start_matches("http://"))),
            "http" => http_val = Some(format!("http://{}", addr.trim_start_matches("http://"))),
            "socks" => {
                socks_val = Some(format!(
                    "socks5h://{}",
                    addr.trim_start_matches("socks://")
                        .trim_start_matches("socks5://")
                        .trim_start_matches("socks5h://")
                ))
            }
            _ => {}
        }
    }

    https_val
        .or(http_val)
        .or(socks_val)
        .map(|url| SystemProxyInfo {
            url,
            source: "windows:registry",
        })
}

#[cfg(target_os = "linux")]
fn detect_linux_system_proxy() -> Option<SystemProxyInfo> {
    let mode_out = crate::modules::wsl_sync::run_command_bounded(
        std::process::Command::new("gsettings").args(["get", "org.gnome.system.proxy", "mode"]),
        None,
        std::time::Duration::from_millis(900),
    )
    .ok()?;
    if !mode_out.status.success() {
        return None;
    }
    let mode = String::from_utf8_lossy(&mode_out.stdout);
    if !mode.trim().contains("manual") {
        return None;
    }

    for (section, scheme, source) in [
        ("https", "http", "linux:gsettings:https"),
        ("http", "http", "linux:gsettings:http"),
        ("socks", "socks5h", "linux:gsettings:socks"),
    ] {
        let schema = format!("org.gnome.system.proxy.{}", section);
        let host_out = crate::modules::wsl_sync::run_command_bounded(
            std::process::Command::new("gsettings").args(["get", &schema, "host"]),
            None,
            std::time::Duration::from_millis(900),
        )
        .ok();
        let port_out = crate::modules::wsl_sync::run_command_bounded(
            std::process::Command::new("gsettings").args(["get", &schema, "port"]),
            None,
            std::time::Duration::from_millis(900),
        )
        .ok();
        if let (Some(h), Some(p)) = (host_out, port_out) {
            if h.status.success() && p.status.success() {
                let host = String::from_utf8_lossy(&h.stdout)
                    .trim()
                    .trim_matches('\'')
                    .to_string();
                let port = String::from_utf8_lossy(&p.stdout).trim().to_string();
                if !host.is_empty() && port != "0" && !port.is_empty() {
                    return Some(SystemProxyInfo {
                        url: format!("{}://{}:{}", scheme, host, port),
                        source,
                    });
                }
            }
        }
    }
    None
}
