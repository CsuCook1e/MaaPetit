//! MirrorChyan 更新检查命令。
//!
//! CDK 只存在于系统凭据库：请求前由 Rust 临时读取，拼进查询参数后立即随请求结束，
//! 前端只拿到 `{ code, msg, data }`，不会接触完整 CDK，也不会把它写进日志。

use serde_json::Value;
use std::collections::HashMap;
use std::sync::{LazyLock, Mutex};
use std::time::Duration;

use maapetit_config::AppConfigState;
use maapetit_config::CredentialKind;
use maapetit_platform::build_user_agent;

const API_BASES: [&str; 2] = [
    "https://mirrorchyan.com/api/resources",
    "https://mirrorchyan.net/api/resources",
];
const MAX_TRUSTED_MIRRORCHYAN_ENTRIES: usize = 32;

/// Host-recorded MirrorChyan download entry bound to the project's `mirrorchyan_rid`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TrustedMirrorChyanDownload {
    pub resource_id: String,
    pub sha256: Option<String>,
}

/// Host-side registry of MirrorChyan download URLs returned directly by the
/// hardcoded MirrorChyan API (`code == 0`), bound to the verified host `mirrorchyan_rid`
/// and normalized 64-hex SHA-256 digest (when provided by the API).
static TRUSTED_MIRRORCHYAN_DOWNLOADS: LazyLock<Mutex<HashMap<String, TrustedMirrorChyanDownload>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

fn is_valid_mirrorchyan_rid(rid: &str) -> bool {
    !rid.is_empty()
        && rid.len() <= 128
        && rid
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.'))
        && !rid.contains("..")
}

/// Read the authoritative `mirrorchyan_rid` declared by the host project's `interface.json`.
pub fn host_mirrorchyan_rid(state: &AppConfigState) -> Option<String> {
    let rid = state
        .interface()?
        .get("mirrorchyan_rid")?
        .as_str()?
        .trim();
    is_valid_mirrorchyan_rid(rid).then(|| rid.to_string())
}

/// Validate that the requested `resource_id` matches the host project's `interface.json`
/// `mirrorchyan_rid` and return the host-authoritative identifier.
pub fn resolve_host_mirrorchyan_rid(
    state: &AppConfigState,
    requested_resource_id: &str,
) -> Result<String, String> {
    let host_rid = host_mirrorchyan_rid(state)
        .ok_or_else(|| "宿主 interface.json 未配置有效的 mirrorchyan_rid，无法检查更新".to_string())?;
    let requested = requested_resource_id.trim();
    if requested.is_empty() {
        return Err("未提供 mirrorchyan_rid，无法检查更新".to_string());
    }
    if requested != host_rid {
        return Err("请求的 resource_id 与当前项目 interface.json 的 mirrorchyan_rid 不一致".to_string());
    }
    Ok(host_rid)
}

fn parse_optional_sha256(raw: Option<&str>) -> Result<Option<String>, ()> {
    let Some(raw) = raw.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let stripped = raw
        .strip_prefix("sha256:")
        .or_else(|| raw.strip_prefix("SHA256:"))
        .unwrap_or(raw)
        .trim();
    if stripped.len() == 64 && stripped.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(Some(stripped.to_ascii_lowercase()))
    } else {
        Err(())
    }
}

fn remember_trusted_response_in(
    cache: &mut HashMap<String, TrustedMirrorChyanDownload>,
    resource_id: &str,
    value: &Value,
) {
    if !is_valid_mirrorchyan_rid(resource_id) {
        return;
    }
    if value.get("code").and_then(|code| code.as_i64()) != Some(0) {
        return;
    }
    let Some(data) = value.get("data") else {
        return;
    };
    let Some(url) = data
        .get("url")
        .and_then(|u| u.as_str())
        .map(str::trim)
        .filter(|u| !u.is_empty())
    else {
        return;
    };
    if super::download::validate_remote_https_url(url).is_err() {
        return;
    }
    let Ok(sha256) = parse_optional_sha256(data.get("sha256").and_then(|s| s.as_str())) else {
        // MirrorChyan returned a malformed sha256; do not trust this download URL.
        return;
    };
    if cache.len() >= MAX_TRUSTED_MIRRORCHYAN_ENTRIES && !cache.contains_key(url) {
        cache.clear();
    }
    cache.insert(
        url.to_string(),
        TrustedMirrorChyanDownload {
            resource_id: resource_id.to_string(),
            sha256,
        },
    );
}

fn remember_trusted_response(resource_id: &str, value: &Value) {
    let mut cache = TRUSTED_MIRRORCHYAN_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    remember_trusted_response_in(&mut cache, resource_id, value);
}

/// Look up whether `url` was issued directly by `check_mirrorchyan_update` for
/// the current host project's `expected_resource_id`.
/// Returns `Some(Some(sha256))` when MirrorChyan supplied a valid SHA-256,
/// `Some(None)` when MirrorChyan issued the URL without a digest, or `None`
/// if `url` was never recorded for `expected_resource_id`.
pub fn lookup_trusted_mirrorchyan_url(
    url: &str,
    expected_resource_id: Option<&str>,
) -> Option<Option<String>> {
    let trimmed = url.trim();
    let expected_rid = expected_resource_id.map(str::trim).filter(|s| !s.is_empty())?;
    if trimmed.is_empty() || !is_valid_mirrorchyan_rid(expected_rid) {
        return None;
    }
    let cache = TRUSTED_MIRRORCHYAN_DOWNLOADS
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    cache
        .get(trimmed)
        .filter(|entry| entry.resource_id == expected_rid)
        .map(|entry| entry.sha256.clone())
}

fn os_param() -> &'static str {
    match std::env::consts::OS {
        "windows" => "win",
        "macos" => "darwin",
        other => other,
    }
}

fn arch_param() -> &'static str {
    match std::env::consts::ARCH {
        "x86_64" => "x64",
        "aarch64" => "arm64",
        other => other,
    }
}

/// 检查 MirrorChyan 更新的核心实现（不依赖 Tauri）。
///
/// 返回原始 `{ code, msg, data }`，由前端复用既有的版本比较与 7001-7005
/// 错误码展示逻辑（保持 PR #67 的 UI 语义不变）。
pub async fn check_mirrorchyan_update(
    state: &AppConfigState,
    resource_id: String,
    current_version: String,
    channel: Option<String>,
    user_agent: Option<String>,
) -> Result<Value, String> {
    let resource_id = resolve_host_mirrorchyan_rid(state, &resource_id)?;

    // 未配置 CDK 时仍允许查询版本（只是拿不到下载链接），与旧行为一致；
    // 只有“配置过但凭据库不可用”才明确报错。
    let cdk = maapetit_config::get_credential_if_configured(state, CredentialKind::Cdk)?
        .filter(|value| !value.trim().is_empty());

    // 优先级：用户手动配置代理最高，直接使用。
    // 未配置手动代理时，参考 download.rs 的 Non-GitHub 下载模式：
    // 先直连（mirrorchyan.com 是国内域名，直连更快），
    // 直连全部失败且检测到系统代理（注册表/环境变量）时，再回退到系统代理。
    let configured_proxy = state.update_proxy()?;
    let sys_proxy = if configured_proxy.is_none() {
        super::download::detect_system_proxy_for_url(API_BASES[0])
    } else {
        None
    };

    let attempts: Vec<Option<&str>> = match (configured_proxy.as_deref(), sys_proxy.as_deref()) {
        (Some(manual), _) => vec![Some(manual)],
        (None, Some(sys)) => vec![None, Some(sys)], // 先直连，失败再用系统代理
        (None, None) => vec![None],
    };

    let normalized_version = format!("v{}", current_version.trim_start_matches(['v', 'V']));
    let channel = channel.unwrap_or_else(|| "stable".to_string());
    let user_agent = user_agent.unwrap_or_else(build_user_agent);

    let mut last_api_response: Option<Value> = None;
    let mut last_error: Option<String> = None;

    for proxy_url in attempts {
        let label = match proxy_url {
            Some(p) => format!("带代理 {}", super::download::describe_proxy(p)),
            None => "直连".to_string(),
        };
        log::info!("[MirrorChyan] 使用 {label} 尝试更新检查");

        let mut all_failed_this_round = true;

        for api_base in API_BASES {
            let url = format!("{api_base}/{resource_id}/latest");
            let mut query: Vec<(&str, String)> = vec![
                ("current_version", normalized_version.clone()),
                ("user_agent", user_agent.clone()),
                ("channel", channel.clone()),
                ("os", os_param().to_string()),
                ("arch", arch_param().to_string()),
            ];
            if let Some(cdk) = cdk.as_deref() {
                query.push(("cdk", cdk.trim().to_string()));
            }

            let response = match super::download::send_pinned_https_get(
                &url,
                proxy_url,
                super::download::RequestOptions::new(
                    Duration::from_secs(6),
                    Duration::from_secs(10),
                    None,
                ),
                &[],
                Some(&query),
            )
            .await
            {
                Ok(response) => response,
                Err(error) => {
                    // 绝不把 URL 写进错误/日志：URL 里带有 CDK。
                    last_error = Some(format!("Mirror酱连接失败：{error}"));
                    log::warn!(
                        "[MirrorChyan] API 请求失败（{}）",
                        if url.contains("mirrorchyan.net") {
                            "备用站"
                        } else {
                            "主站"
                        }
                    );
                    continue;
                }
            };

            let status = response.status();
            let body = response.text().await.unwrap_or_default();
            if !status.is_success() {
                last_error = Some(format!("Mirror酱返回 HTTP {}", status.as_u16()));
                continue;
            }

            match serde_json::from_str::<Value>(&body) {
                Ok(value) => {
                    if value.get("code").and_then(|code| code.as_i64()) == Some(0) {
                        remember_trusted_response(&resource_id, &value);
                        return Ok(value);
                    }
                    // 业务错误仍保留响应体：前端需要 code/msg/data 展示 7001-7005。
                    last_api_response = Some(value);
                    all_failed_this_round = false;
                }
                Err(_) => {
                    last_error = Some("Mirror酱返回了无法解析的响应".to_string());
                }
            }
        }

        // 这一轮至少有一个站返回了有效业务响应（非全部连接失败），不再回退。
        if !all_failed_this_round {
            break;
        }
    }

    if let Some(value) = last_api_response {
        return Ok(value);
    }
    Err(last_error.unwrap_or_else(|| "Mirror酱连接失败或超时".to_string()))
}

#[cfg(test)]
mod tests {
    use super::{
        arch_param, check_mirrorchyan_update, host_mirrorchyan_rid, os_param,
        remember_trusted_response_in, resolve_host_mirrorchyan_rid, TrustedMirrorChyanDownload,
    };
    use maapetit_config::AppConfigState;
    use std::collections::HashMap;

    #[test]
    fn platform_params_match_frontend_contract() {
        // 这两个值必须与 updateService.ts 的 os/arch 参数保持一致。
        assert!(matches!(os_param(), "win" | "darwin" | "linux"));
        assert!(matches!(arch_param(), "x64" | "arm64"));
    }

    #[test]
    fn resolves_and_binds_mirrorchyan_rid_strictly_from_host_interface_json() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();

        // Missing interface.json -> rejected
        let state_missing = AppConfigState::acquire(root, root).unwrap();
        assert_eq!(host_mirrorchyan_rid(&state_missing), None);
        assert!(resolve_host_mirrorchyan_rid(&state_missing, "MaaPetit").is_err());

        // interface.json with mirrorchyan_rid -> only exact match accepted
        let dir_valid = tempfile::tempdir().unwrap();
        std::fs::write(
            dir_valid.path().join("interface.json"),
            r#"{"name":"MaaPetit","version":"v0.3.0","mirrorchyan_rid":"MaaPetit"}"#,
        )
        .unwrap();
        let state_valid = AppConfigState::acquire(dir_valid.path(), dir_valid.path()).unwrap();
        assert_eq!(
            host_mirrorchyan_rid(&state_valid).as_deref(),
            Some("MaaPetit")
        );
        assert_eq!(
            resolve_host_mirrorchyan_rid(&state_valid, "MaaPetit").unwrap(),
            "MaaPetit"
        );
        assert_eq!(
            resolve_host_mirrorchyan_rid(&state_valid, " MaaPetit ").unwrap(),
            "MaaPetit"
        );
        for forged in ["", "OtherProject", "MaaPetit/../../evil", "maapetit"] {
            assert!(
                resolve_host_mirrorchyan_rid(&state_valid, forged).is_err(),
                "forged/mismatched resource_id must be rejected: {forged:?}"
            );
        }
    }

    #[test]
    fn remembers_only_valid_https_mirrorchyan_downloads_with_normalized_sha256_and_rid() {
        let mut cache = HashMap::new();
        let valid_hash = "A".repeat(64);
        remember_trusted_response_in(
            &mut cache,
            "MaaPetit",
            &serde_json::json!({
                "code": 0,
                "data": {
                    "url": "https://cdn.mirrorchyan.com/pkg/MaaPetit-v2.8.0.zip",
                    "sha256": format!("SHA256:{valid_hash}")
                }
            }),
        );
        assert_eq!(
            cache.get("https://cdn.mirrorchyan.com/pkg/MaaPetit-v2.8.0.zip"),
            Some(&TrustedMirrorChyanDownload {
                resource_id: "MaaPetit".to_string(),
                sha256: Some("a".repeat(64)),
            })
        );

        // Non-zero code, plaintext HTTP, loopback URL, invalid rid, or malformed sha256 must never be recorded.
        remember_trusted_response_in(
            &mut cache,
            "../evil",
            &serde_json::json!({
                "code": 0,
                "data": { "url": "https://cdn.mirrorchyan.com/pkg/bad-rid.zip" }
            }),
        );
        for rejected in [
            serde_json::json!({
                "code": 7001,
                "data": { "url": "https://cdn.mirrorchyan.com/pkg/expired.zip" }
            }),
            serde_json::json!({
                "code": 0,
                "data": { "url": "http://cdn.mirrorchyan.com/pkg/plain.zip" }
            }),
            serde_json::json!({
                "code": 0,
                "data": { "url": "https://127.0.0.1/pkg/local.zip" }
            }),
            serde_json::json!({
                "code": 0,
                "data": {
                    "url": "https://cdn.mirrorchyan.com/pkg/badhash.zip",
                    "sha256": "not-a-valid-sha256"
                }
            }),
        ] {
            remember_trusted_response_in(&mut cache, "MaaPetit", &rejected);
        }
        assert_eq!(cache.len(), 1);
    }

    #[tokio::test]
    async fn check_mirrorchyan_update_rejects_mismatched_resource_id_before_network() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("interface.json"),
            r#"{"name":"MaaPetit","version":"v0.3.0","mirrorchyan_rid":"MaaPetit"}"#,
        )
        .unwrap();
        let state = AppConfigState::acquire(root, root).unwrap();
        let error = check_mirrorchyan_update(
            &state,
            "ArbitraryOtherProject".into(),
            "0.3.0".into(),
            None,
            None,
        )
        .await
        .unwrap_err();
        assert!(error.contains("mirrorchyan_rid"), "{error}");
    }

    #[tokio::test]
    async fn locked_proxy_blocks_mirrorchyan_check_without_fallback() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path();
        std::fs::write(
            root.join("interface.json"),
            r#"{"name":"MaaPetit","version":"v0.3.0","mirrorchyan_rid":"MaaPetit"}"#,
        )
        .unwrap();
        let config_dir = root.join("config");
        std::fs::create_dir_all(&config_dir).unwrap();
        std::fs::write(
            config_dir.join("mxu-MaaPetit.json"),
            serde_json::to_vec(&serde_json::json!({
                "version": "1.0",
                "settings": { "proxy": { "url": "enc:v2:damaged" } },
                "instances": []
            }))
            .unwrap(),
        )
        .unwrap();
        let state = AppConfigState::acquire(root, root).unwrap();
        let error = check_mirrorchyan_update(&state, "MaaPetit".into(), "0.3.0".into(), None, None)
            .await
            .unwrap_err();
        assert!(error.contains("无法验证"), "{error}");
    }
}
