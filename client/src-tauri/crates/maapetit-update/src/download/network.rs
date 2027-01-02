//! Bounded DNS resolution, conservative public-IP classification, and pinned
//! connection handling for updater HTTP/HTTPS requests.
//!
//! Security model (aligned with `maapetit-notification::webhook::destination`):
//! - **Direct mode (`proxy_url == None`)**:
//!   1. Validates credential-free `https://` URL and rejects local host suffixes.
//!   2. Performs process-wide bounded blocking DNS resolution (max 16 concurrent
//!      lookups, 5s timeout, permit held until OS lookup returns).
//!   3. Requires **every** returned IP address to pass the conservative public
//!      unicast allowlist (rejects loopback, RFC1918, link-local, CGNAT, Azure
//!      VIP, benchmarking, reserved, IPv4-mapped/compatible, NAT64, ULA, etc.).
//!   4. Pins the verified addresses via `reqwest::ClientBuilder::resolve_to_addrs`
//!      with `.no_proxy()` and `.redirect(Policy::none())` so the connector never
//!      performs a second DNS lookup or DNS-rebinding connection.
//!   5. Follows redirects manually (up to `MAX_REDIRECTS = 10`), applying steps
//!      1–4 to **every** redirect hop and stripping `Authorization` on cross-host
//!      redirects.
//! - **Explicit proxy mode (`proxy_url == Some(proxy)`)**:
//!   - Validates credential-free `https://`, rejects local host suffixes and
//!     non-public IP literals on **both** the initial URL and every redirect hop,
//!     and routes the connection through the configured proxy with
//!     `.redirect(Policy::none())`. Remote hostname DNS resolution is performed
//!     by the configured proxy server (e.g. `socks5h://` / HTTP `CONNECT`), so
//!     local DNS pinning is intentionally skipped in proxy mode.

#![forbid(unsafe_code)]

use log::{error, warn};
use maapetit_platform::build_user_agent;
use reqwest::header::{HeaderName, AUTHORIZATION, LOCATION};
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr, ToSocketAddrs},
    sync::{Arc, LazyLock},
    time::Duration,
};
use tokio::sync::Semaphore;

use super::proxy::describe_proxy;

const MAX_CONCURRENT_DNS_LOOKUPS: usize = 16;
const DNS_LOOKUP_TIMEOUT: Duration = Duration::from_secs(5);
pub(crate) const MAX_REDIRECTS: usize = 10;

static DNS_LOOKUP_SEMAPHORE: LazyLock<Arc<Semaphore>> =
    LazyLock::new(|| Arc::new(Semaphore::new(MAX_CONCURRENT_DNS_LOOKUPS)));

/// Explicit connection mode distinguishing local DNS pinning (direct) from
/// proxy-side resolution (explicit HTTP/SOCKS proxy).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ConnectionMode<'a> {
    Direct,
    Proxy(&'a str),
}

impl<'a> ConnectionMode<'a> {
    pub(crate) fn from_proxy(proxy_url: Option<&'a str>) -> Self {
        match proxy_url.map(str::trim).filter(|s| !s.is_empty()) {
            Some(proxy) => Self::Proxy(proxy),
            None => Self::Direct,
        }
    }
}

/// Request timing and redirect limits for [`send_pinned_https_get`].
#[derive(Debug, Clone, Copy)]
pub(crate) struct RequestOptions {
    pub(crate) connect_timeout: Duration,
    pub(crate) timeout: Duration,
    pub(crate) read_timeout: Option<Duration>,
    pub(crate) max_redirects: usize,
}

impl RequestOptions {
    pub(crate) fn new(
        connect_timeout: Duration,
        timeout: Duration,
        read_timeout: Option<Duration>,
    ) -> Self {
        Self {
            connect_timeout,
            timeout,
            read_timeout,
            max_redirects: MAX_REDIRECTS,
        }
    }
}

/// Conservative subset of global unicast IPv4 addresses.
/// Excludes RFC1918, loopback, link-local, CGNAT (`100.64.0.0/10`), Azure
/// platform VIP (`168.63.129.16`), IETF protocol assignments (`192.0.0.0/24`),
/// 6to4 relay (`192.88.99.0/24`), documentation, benchmarking (`198.18.0.0/15`),
/// "this network" (`0.0.0.0/8`), multicast, broadcast, and reserved (`240.0.0.0/4`).
fn is_public_ipv4(v4: Ipv4Addr) -> bool {
    !v4.is_private()
        && !v4.is_loopback()
        && !v4.is_link_local()
        && !v4.is_documentation()
        && !matches!(
            v4.octets(),
            [0 | 224..=255, ..]
                | [100, 64..=127, ..]
                | [168, 63, 129, 16]
                | [192, 0, 0, _]
                | [192, 88, 99, _]
                | [198, 18 | 19, ..]
        )
}

/// Conservative subset of global unicast IPv6 addresses.
/// Excludes deprecated IPv4-compatible (`::/96`, including `::1.1.1.1`),
/// NAT64 (`64:ff9b::/96`, `64:ff9b:1::/48`), ULA (`fc00::/7`), link-local
/// (`fe80::/10`), loopback (`::1`), unspecified (`::`), multicast (`ff00::/8`),
/// Teredo (`2001::/32`), 6to4 (`2002::/16`), documentation (`2001:db8::/32`,
/// `3fff::/20`), and discard (`100::/64`). IPv4-mapped addresses (`::ffff:0:0/96`)
/// are canonicalized to IPv4 by [`is_public_ip`] before reaching this check.
fn is_public_ipv6(v6: Ipv6Addr) -> bool {
    let [first, second, ..] = v6.segments();
    matches!(first, 0x2000..=0x3fff)
        && !matches!(
            (first, second),
            (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
        )
}

/// Returns `true` iff `ip` is in the conservative public global-unicast set.
pub(crate) fn is_public_ip(ip: IpAddr) -> bool {
    match ip.to_canonical() {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

/// Validate a parsed remote HTTPS URL (syntax, scheme, credentials, host suffix,
/// and literal IP classification).
pub fn validate_remote_https_parsed_url(parsed: &reqwest::Url) -> Result<(), String> {
    if parsed.scheme() != "https" {
        return Err("下载地址必须使用 HTTPS 协议".into());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("下载地址不允许包含凭据".into());
    }
    let Some(raw_host) = parsed.host_str() else {
        return Err("下载地址缺少有效主机名".into());
    };
    let host_unbracketed = raw_host
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .unwrap_or(raw_host);
    if let Ok(ip) = host_unbracketed.parse::<IpAddr>() {
        if !is_public_ip(ip) {
            return Err("下载地址不允许指向本地或内网地址".into());
        }
        return Ok(());
    }
    let lower = raw_host.trim_end_matches('.').to_ascii_lowercase();
    if lower.is_empty()
        || lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
    {
        return Err("下载地址不允许指向本地或内网主机".into());
    }
    Ok(())
}

/// Parse and validate a raw remote HTTPS download URL.
pub fn validate_remote_https_url(raw: &str) -> Result<reqwest::Url, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 {
        return Err("无效的下载地址".into());
    }
    let parsed = reqwest::Url::parse(trimmed).map_err(|_| "无效的下载地址".to_string())?;
    validate_remote_https_parsed_url(&parsed)?;
    Ok(parsed)
}

/// Require non-empty DNS answers and verify **every** returned IP is public.
pub(crate) fn check_public_addresses(addresses: &[SocketAddr]) -> Result<(), String> {
    if addresses.is_empty() {
        return Err("目标域名未解析出有效地址".into());
    }
    for address in addresses {
        if !is_public_ip(address.ip()) {
            return Err("目标域名解析结果包含本地或内网地址，已拒绝连接".into());
        }
    }
    Ok(())
}

/// Bound concurrent blocking DNS lookups process-wide. The semaphore permit is
/// moved into the blocking task so timed-out OS lookups cannot accumulate
/// unbounded threads.
async fn resolve_bounded<F>(
    semaphore: &Arc<Semaphore>,
    timeout: Duration,
    lookup: F,
) -> Result<Vec<SocketAddr>, String>
where
    F: FnOnce() -> std::io::Result<Vec<SocketAddr>> + Send + 'static,
{
    let deadline = tokio::time::Instant::now() + timeout;
    let permit = tokio::time::timeout_at(deadline, Arc::clone(semaphore).acquire_owned())
        .await
        .map_err(|_| "DNS 解析排队超时".to_string())?
        .map_err(|_| "DNS 解析信号量不可用".to_string())?;
    let handle = tokio::task::spawn_blocking(move || {
        let _permit = permit;
        lookup()
    });
    tokio::time::timeout_at(deadline, handle)
        .await
        .map_err(|_| "DNS 解析超时".to_string())?
        .map_err(|_| "DNS 解析任务异常".to_string())?
        .map_err(|_| "DNS 解析失败".to_string())
}

async fn resolve_host_system(host: &str) -> Result<Vec<SocketAddr>, String> {
    let name = host.trim_matches(['[', ']']);
    if let Ok(ip) = name.parse::<IpAddr>() {
        return Ok(vec![SocketAddr::new(ip, 0)]);
    }
    let owned = name.to_owned();
    resolve_bounded(&DNS_LOOKUP_SEMAPHORE, DNS_LOOKUP_TIMEOUT, move || {
        (owned, 0).to_socket_addrs().map(Iterator::collect)
    })
    .await
}

fn build_hop_client(
    mode: ConnectionMode<'_>,
    pinned: Option<(&str, &[SocketAddr])>,
    options: RequestOptions,
) -> Result<reqwest::Client, String> {
    let mut builder = reqwest::Client::builder()
        .user_agent(build_user_agent())
        .connect_timeout(options.connect_timeout)
        .timeout(options.timeout)
        .redirect(reqwest::redirect::Policy::none())
        .no_proxy();
    if let Some(rt) = options.read_timeout {
        builder = builder.read_timeout(rt);
    }
    match mode {
        ConnectionMode::Direct => {
            if let Some((host, addrs)) = pinned {
                builder = builder.resolve_to_addrs(host, addrs);
            }
        }
        ConnectionMode::Proxy(proxy) => {
            let reqwest_proxy = reqwest::Proxy::all(proxy).map_err(|e| {
                error!("代理配置失败: {} (代理地址: {})", e, describe_proxy(proxy));
                format!(
                    "代理配置失败: {}。请检查代理格式是否正确（支持 http:// 或 socks5://）",
                    e
                )
            })?;
            builder = builder.proxy(reqwest_proxy);
        }
    }
    builder
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {}", e))
}

fn is_redirect_status(status: reqwest::StatusCode) -> bool {
    matches!(
        status,
        reqwest::StatusCode::MOVED_PERMANENTLY
            | reqwest::StatusCode::FOUND
            | reqwest::StatusCode::SEE_OTHER
            | reqwest::StatusCode::TEMPORARY_REDIRECT
            | reqwest::StatusCode::PERMANENT_REDIRECT
    )
}

fn same_origin_host(a: &reqwest::Url, b: &reqwest::Url) -> bool {
    a.scheme() == b.scheme()
        && a.host_str()
            .zip(b.host_str())
            .is_some_and(|(ha, hb)| ha.eq_ignore_ascii_case(hb))
        && a.port_or_known_default() == b.port_or_known_default()
}

/// Execute an HTTPS GET request with bounded DNS resolution, all-IP checking,
/// connection pinning (direct mode), and manual hop-by-hop redirect validation.
pub(crate) async fn send_pinned_https_get(
    initial_url: &str,
    proxy_url: Option<&str>,
    options: RequestOptions,
    headers: &[(HeaderName, String)],
    query: Option<&[(&str, String)]>,
) -> Result<reqwest::Response, String> {
    let mut url = validate_remote_https_url(initial_url)?;
    if let Some(params) = query {
        let mut pairs = url.query_pairs_mut();
        for (k, v) in params {
            pairs.append_pair(k, v);
        }
    }
    let mode = ConnectionMode::from_proxy(proxy_url);
    send_pinned_get_impl(
        url,
        mode,
        options,
        headers,
        true,
        |host| async move {
            let addrs = resolve_host_system(&host).await?;
            check_public_addresses(&addrs)?;
            Ok(addrs)
        },
    )
    .await
}

/// Internal redirect/pinning loop parameterized by a DNS resolver future so
/// unit tests can inject deterministic DNS answers and local listeners.
async fn send_pinned_get_impl<R, Fut>(
    initial_url: reqwest::Url,
    mode: ConnectionMode<'_>,
    options: RequestOptions,
    headers: &[(HeaderName, String)],
    enforce_https: bool,
    mut resolve_and_check: R,
) -> Result<reqwest::Response, String>
where
    R: FnMut(String) -> Fut,
    Fut: std::future::Future<Output = Result<Vec<SocketAddr>, String>>,
{
    let initial_origin = initial_url.clone();
    let mut current_url = initial_url;

    for hop in 0..=options.max_redirects {
        if enforce_https {
            validate_remote_https_parsed_url(&current_url)?;
        }
        let host = current_url
            .host_str()
            .ok_or_else(|| "下载地址缺少有效主机名".to_string())?
            .to_owned();

        let pinned_addrs = match mode {
            ConnectionMode::Direct => Some(resolve_and_check(host.clone()).await?),
            ConnectionMode::Proxy(_) => None,
        };
        let pinned_ref = pinned_addrs.as_deref().map(|addrs| (host.as_str(), addrs));
        let client = build_hop_client(mode, pinned_ref, options)?;

        let keep_auth = same_origin_host(&initial_origin, &current_url);
        let mut request = client.get(current_url.clone());
        for (name, value) in headers {
            if !keep_auth && *name == AUTHORIZATION {
                continue;
            }
            request = request.header(name, value);
        }

        let response = request
            .send()
            .await
            .map_err(|e| e.without_url().to_string())?;

        if !is_redirect_status(response.status()) {
            return Ok(response);
        }
        if hop >= options.max_redirects {
            return Err("重定向次数过多".into());
        }
        let location = response
            .headers()
            .get(LOCATION)
            .and_then(|value| value.to_str().ok())
            .ok_or_else(|| "重定向响应缺少 Location 头".to_string())?;
        let next_url = current_url
            .join(location)
            .map_err(|_| "重定向目标地址无效".to_string())?;
        if enforce_https {
            if let Err(reason) = validate_remote_https_parsed_url(&next_url) {
                warn!("[更新网络] 拦截不安全的重定向目标: {reason}");
                return Err(reason);
            }
        }
        current_url = next_url;
    }
    Err("重定向次数过多".into())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Write};
    use std::net::TcpListener;

    #[test]
    fn public_ip_classifier_rejects_all_non_public_and_mixed_dns_answers() {
        let public = [
            "1.1.1.1:0".parse().unwrap(),
            "[2606:4700:4700::1111]:0".parse().unwrap(),
        ];
        assert!(check_public_addresses(&public).is_ok());
        assert!(check_public_addresses(&[]).is_err());

        for non_public in [
            "0.0.0.0",
            "10.0.0.1",
            "100.64.0.1",
            "100.100.100.200",
            "127.0.0.1",
            "168.63.129.16",
            "169.254.169.254",
            "172.16.0.1",
            "192.0.0.1",
            "192.0.2.1",
            "192.88.99.1",
            "192.168.1.1",
            "198.18.0.1",
            "198.19.255.254",
            "224.0.0.1",
            "240.0.0.1",
            "255.255.255.255",
            "::",
            "::1",
            "::1.1.1.1",
            "::127.0.0.1",
            "::ffff:127.0.0.1",
            "::ffff:10.0.0.1",
            "::ffff:100.64.0.1",
            "64:ff9b::127.0.0.1",
            "64:ff9b::1.1.1.1",
            "64:ff9b:1::1",
            "100::1",
            "2001:db8::1",
            "2002::1",
            "3fff::1",
            "fc00::1",
            "fd00:ec2::254",
            "fe80::1",
            "ff02::1",
        ] {
            let addr = SocketAddr::new(non_public.parse().unwrap(), 0);
            assert!(
                !is_public_ip(addr.ip()),
                "non-public IP must be rejected: {non_public}"
            );
            // Even when mixed with a public IP, the entire DNS answer must be rejected.
            assert!(
                check_public_addresses(&[public[0], addr]).is_err(),
                "mixed DNS answer containing {non_public} must be rejected"
            );
        }
    }

    #[test]
    fn blocking_dns_lookup_retains_permit_after_timeout_or_shutdown() {
        let permits = Arc::new(Semaphore::new(1));
        let (started, ready) = tokio::sync::oneshot::channel();
        let (release, wait) = std::sync::mpsc::channel();
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        runtime.block_on(async {
            let lookup = resolve_bounded(&permits, DNS_LOOKUP_TIMEOUT, move || {
                started.send(()).unwrap();
                wait.recv().unwrap();
                Ok(Vec::new())
            });
            tokio::select! {
                _ = lookup => panic!("blocked lookup returned early"),
                result = ready => result.unwrap(),
            }
        });
        runtime.shutdown_background();
        assert_eq!(permits.available_permits(), 0);
        release.send(()).unwrap();
        let next = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .unwrap();
        let addresses = next
            .block_on(resolve_bounded(&permits, DNS_LOOKUP_TIMEOUT, || {
                Ok(vec!["1.1.1.1:0".parse().unwrap()])
            }))
            .unwrap();
        assert_eq!(addresses.len(), 1);
        assert_eq!(permits.available_permits(), 1);
    }

    #[tokio::test]
    async fn direct_mode_rejects_domain_resolving_to_private_or_loopback_ip() {
        let url = reqwest::Url::parse("https://update.example/pkg.zip").unwrap();
        let opts = RequestOptions::new(Duration::from_secs(2), Duration::from_secs(5), None);
        let err = send_pinned_get_impl(
            url,
            ConnectionMode::Direct,
            opts,
            &[],
            true,
            |_host| async {
                let resolved = vec!["127.0.0.1:0".parse().unwrap()];
                check_public_addresses(&resolved)?;
                Ok(resolved)
            },
        )
        .await
        .expect_err("DNS answer resolving to 127.0.0.1 must be blocked");
        assert!(err.contains("本地或内网"), "unexpected error: {err}");
    }

    #[tokio::test]
    async fn redirect_hop_validates_dns_target_pins_connection_and_strips_cross_host_auth() {
        let origin = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin.local_addr().unwrap();
        let cdn = TcpListener::bind("127.0.0.1:0").unwrap();
        let cdn_addr = cdn.local_addr().unwrap();

        let origin_thread = std::thread::spawn(move || {
            let (mut sock, _) = origin.accept().unwrap();
            let mut reader = BufReader::new(&sock);
            let mut host_hdr = None;
            let mut auth_hdr = None;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                let lower = line.to_ascii_lowercase();
                if let Some(v) = lower.strip_prefix("host: ") {
                    host_hdr = Some(v.trim().to_owned());
                } else if let Some(v) = lower.strip_prefix("authorization: ") {
                    auth_hdr = Some(v.trim().to_owned());
                }
            }
            assert_eq!(host_hdr.as_deref(), Some(format!("origin.invalid:{}", origin_addr.port()).as_str()));
            assert_eq!(auth_hdr.as_deref(), Some("bearer secret-token"));
            let resp = format!(
                "HTTP/1.1 302 Found\r\nLocation: http://cdn.invalid:{}/asset.bin\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                cdn_addr.port()
            );
            sock.write_all(resp.as_bytes()).unwrap();
        });

        let cdn_thread = std::thread::spawn(move || {
            let (mut sock, _) = cdn.accept().unwrap();
            let mut reader = BufReader::new(&sock);
            let mut host_hdr = None;
            let mut auth_hdr = None;
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
                let lower = line.to_ascii_lowercase();
                if let Some(v) = lower.strip_prefix("host: ") {
                    host_hdr = Some(v.trim().to_owned());
                } else if let Some(v) = lower.strip_prefix("authorization: ") {
                    auth_hdr = Some(v.trim().to_owned());
                }
            }
            assert_eq!(host_hdr.as_deref(), Some(format!("cdn.invalid:{}", cdn_addr.port()).as_str()));
            assert!(auth_hdr.is_none(), "Authorization must be stripped on cross-host redirect");
            let resp = "HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok";
            sock.write_all(resp.as_bytes()).unwrap();
        });

        let start_url =
            reqwest::Url::parse(&format!("http://origin.invalid:{}/start", origin_addr.port()))
                .unwrap();
        let headers = [(AUTHORIZATION, "Bearer secret-token".to_string())];
        let opts = RequestOptions::new(Duration::from_secs(2), Duration::from_secs(5), None);
        let resp = send_pinned_get_impl(
            start_url,
            ConnectionMode::Direct,
            opts,
            &headers,
            false,
            move |host| async move {
                match host.as_str() {
                    "origin.invalid" => Ok(vec![SocketAddr::new(origin_addr.ip(), 0)]),
                    "cdn.invalid" => Ok(vec![SocketAddr::new(cdn_addr.ip(), 0)]),
                    other => Err(format!("unexpected host: {other}")),
                }
            },
        )
        .await
        .expect("pinned redirect across valid hops must succeed");
        assert_eq!(resp.status(), reqwest::StatusCode::OK);
        assert_eq!(resp.text().await.unwrap(), "ok");
        origin_thread.join().unwrap();
        cdn_thread.join().unwrap();
    }

    #[tokio::test]
    async fn redirect_hop_blocks_private_dns_resolution_and_http_downgrade() {
        // Case 1: Redirect to a domain whose DNS resolves to a private IP.
        let origin = TcpListener::bind("127.0.0.1:0").unwrap();
        let origin_addr = origin.local_addr().unwrap();
        let origin_thread = std::thread::spawn(move || {
            let (mut sock, _) = origin.accept().unwrap();
            let mut reader = BufReader::new(&sock);
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap() == 0 || line == "\r\n" {
                    break;
                }
            }
            let resp = "HTTP/1.1 302 Found\r\nLocation: http://evil-rebind.invalid/secret\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
            sock.write_all(resp.as_bytes()).unwrap();
        });

        let start_url =
            reqwest::Url::parse(&format!("http://origin.invalid:{}/start", origin_addr.port()))
                .unwrap();
        let opts = RequestOptions::new(Duration::from_secs(2), Duration::from_secs(5), None);
        let err = send_pinned_get_impl(
            start_url,
            ConnectionMode::Direct,
            opts,
            &[],
            false,
            move |host| async move {
                if host == "origin.invalid" {
                    Ok(vec![SocketAddr::new(origin_addr.ip(), 0)])
                } else {
                    let bad = vec!["169.254.169.254:0".parse().unwrap()];
                    check_public_addresses(&bad)?;
                    Ok(bad)
                }
            },
        )
        .await
        .expect_err("redirect to domain resolving to metadata IP must be blocked");
        assert!(err.contains("本地或内网"), "unexpected error: {err}");
        origin_thread.join().unwrap();

        // Case 2: HTTPS mode blocks plaintext HTTP redirect target and non-public IP literals.
        for bad_target in [
            "http://github.com/architect9331/MaaPetit/releases/download/v1.0.0/pkg.zip",
            "https://127.0.0.1/secret",
            "https://169.254.169.254/latest/meta-data/",
            "https://localhost/internal",
            "https://[::ffff:127.0.0.1]/secret",
            "https://[::127.0.0.1]/secret",
            "https://[64:ff9b::127.0.0.1]/secret",
            "https://198.18.0.1/bench",
            "https://240.0.0.1/reserved",
        ] {
            let parsed = reqwest::Url::parse(bad_target).unwrap();
            assert!(
                validate_remote_https_parsed_url(&parsed).is_err(),
                "must reject {bad_target}"
            );
        }
    }

    #[tokio::test]
    async fn proxy_mode_rejects_local_targets_and_skips_local_dns_pinning() {
        assert_eq!(ConnectionMode::from_proxy(None), ConnectionMode::Direct);
        assert_eq!(ConnectionMode::from_proxy(Some("   ")), ConnectionMode::Direct);
        assert_eq!(
            ConnectionMode::from_proxy(Some("http://127.0.0.1:7890")),
            ConnectionMode::Proxy("http://127.0.0.1:7890")
        );

        let opts = RequestOptions::new(Duration::from_secs(1), Duration::from_secs(2), None);
        // Even with an explicit proxy, local/private literal targets and plaintext HTTP are rejected before connecting.
        for bad in [
            "http://github.com/a/b",
            "https://127.0.0.1/secret",
            "https://localhost/secret",
            "https://169.254.169.254/latest/meta-data/",
        ] {
            assert!(
                send_pinned_https_get(bad, Some("http://127.0.0.1:7890"), opts, &[], None)
                    .await
                    .is_err(),
                "proxy mode must still reject {bad}"
            );
        }

        // Verify proxy mode does NOT invoke the local DNS resolver callback.
        let dns_called = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let dns_flag = Arc::clone(&dns_called);
        let url = reqwest::Url::parse("https://public.example/file.zip").unwrap();
        let _ = send_pinned_get_impl(
            url,
            ConnectionMode::Proxy("http://127.0.0.1:1"),
            opts,
            &[],
            true,
            move |_host| {
                dns_flag.store(true, std::sync::atomic::Ordering::SeqCst);
                async { Ok(vec!["1.1.1.1:0".parse().unwrap()]) }
            },
        )
        .await;
        assert!(
            !dns_called.load(std::sync::atomic::Ordering::SeqCst),
            "explicit proxy mode delegates hostname DNS to the proxy instead of local lookup"
        );
    }
}
