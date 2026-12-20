use super::submission::{
    delivery_client, request_deadline, send_request, Deadline, Failure, Progress,
};
use super::{status_error, DeliveryCode, DeliveryPhase, NotificationOperation};
use std::collections::HashSet;

fn ensure_http_url(url: &str) -> Result<(), String> {
    if (url.starts_with("https://") || url.starts_with("http://"))
        && reqwest::Url::parse(url).is_ok_and(|url| url.has_host())
    {
        Ok(())
    } else {
        Err("地址需要以 http:// 或 https:// 开头".to_string())
    }
}

pub(super) fn valid_destination(url: &str, headers: &str, body: &str) -> bool {
    ensure_http_url(url.trim()).is_ok()
        && parse_custom_headers(headers).is_ok()
        && render_custom_body(body, "", "", "").is_ok()
}

pub(super) struct Webhook {
    pub url: String,
    pub headers: String,
    pub body: String,
}

/// 把标题 / 内容嵌入 JSON 字符串字面量时的转义：用 serde_json 生成字符串表示再去掉外层引号，
/// 覆盖引号、反斜杠、Tab、CR、LF 及其他控制字符，且保留原始换行语义（\r 不丢弃）。
pub(super) fn escape_json_string(value: &str) -> String {
    let serialized = serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string());
    serialized
        .strip_prefix('"')
        .and_then(|s| s.strip_suffix('"'))
        .unwrap_or("")
        .to_string()
}

/// 检查模板中所有占位符是否都位于 JSON 字符串字面量内（跟踪引号与转义状态）。
/// 占位符值是按 JSON 字符串内容转义的，放在字符串外会改变 JSON 结构或类型，一律拒绝。
fn placeholders_inside_strings(template: &str) -> bool {
    let bytes = template.as_bytes();
    let mut in_string = false;
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'\\' if in_string => {
                i += 2;
                continue;
            }
            b'"' => in_string = !in_string,
            b'{' if !in_string => {
                for placeholder in ["{title}", "{content}", "{time}"] {
                    if template[i..].starts_with(placeholder) {
                        return false;
                    }
                }
            }
            _ => {}
        }
        i += 1;
    }
    true
}

const PLACEHOLDER_SENTINELS: [(&str, &str); 3] = [
    ("{title}", "__MXU_PH_TITLE__"),
    ("{content}", "__MXU_PH_CONTENT__"),
    ("{time}", "__MXU_PH_TIME__"),
];

/// 单次扫描替换占位符：只替换模板中原本出现的占位符，已插入的值不再被扫描，
/// 避免标题 / 正文里恰好含有「{time}」等字样时被二次替换。
fn substitute_placeholders(template: &str, values: &[(&str, String)]) -> String {
    let mut rendered = String::with_capacity(template.len());
    let mut rest = template;
    while !rest.is_empty() {
        let mut matched = false;
        for (placeholder, value) in values {
            if let Some(tail) = rest.strip_prefix(placeholder) {
                rendered.push_str(value);
                rest = tail;
                matched = true;
                break;
            }
        }
        if matched {
            continue;
        }
        let ch_len = rest.chars().next().map_or(1, |c| c.len_utf8());
        rendered.push_str(&rest[..ch_len]);
        rest = &rest[ch_len..];
    }
    rendered
}

/// 占位符不得位于 JSON 键名中：先用哨兵值渲染并解析模板，任一键名包含哨兵即拒绝。
/// 探针解析失败（模板本身结构不合法）时不在此处报错，交给最终 JSON 校验给出统一错误。
fn placeholders_not_in_keys(template: &str) -> bool {
    let values: Vec<(&str, String)> = PLACEHOLDER_SENTINELS
        .iter()
        .map(|(placeholder, sentinel)| (*placeholder, sentinel.to_string()))
        .collect();
    let probe = substitute_placeholders(template, &values);
    let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&probe) else {
        return true;
    };
    fn key_contains_sentinel(value: &serde_json::Value) -> bool {
        match value {
            serde_json::Value::Object(map) => map.iter().any(|(key, child)| {
                PLACEHOLDER_SENTINELS
                    .iter()
                    .any(|(_, sentinel)| key.contains(sentinel))
                    || key_contains_sentinel(child)
            }),
            serde_json::Value::Array(items) => items.iter().any(key_contains_sentinel),
            _ => false,
        }
    }
    !key_contains_sentinel(&parsed)
}

/// 渲染 CustomWebhook 请求体：替换 {title} / {content} / {time} 后校验整体是合法 JSON。
/// 模板约定：占位符必须位于 JSON 字符串值内（不能位于键名或字符串外）；替换后不是
/// 合法 JSON 时拒绝发送并报错，错误信息不回显请求体内容（可能内嵌凭据）。
pub(super) fn render_custom_body(
    body_template: &str,
    title: &str,
    content: &str,
    time: &str,
) -> Result<String, String> {
    if !placeholders_inside_strings(body_template) {
        return Err("请求体模板中的占位符必须位于 JSON 字符串值内".to_string());
    }
    if !placeholders_not_in_keys(body_template) {
        return Err("请求体模板中的占位符不能位于 JSON 键名中".to_string());
    }
    let body = substitute_placeholders(
        body_template,
        &[
            ("{title}", escape_json_string(title)),
            ("{content}", escape_json_string(content)),
            ("{time}", time.to_string()),
        ],
    );
    if serde_json::from_str::<serde_json::Value>(&body).is_err() {
        return Err("请求体模板替换后不是合法 JSON，请检查模板".to_string());
    }
    Ok(body)
}

/// 解析 CustomWebhook 请求头（每行「名称: 值」）。
/// 非法行、空名称、重复名称（不区分大小写）都明确报错，只报行号 / 头名称，不回显头的值。
pub(super) fn parse_custom_headers(
    headers: &str,
) -> Result<Vec<(reqwest::header::HeaderName, reqwest::header::HeaderValue)>, String> {
    let mut parsed = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for (index, line) in headers.lines().enumerate() {
        let line_no = index + 1;
        if line.trim().is_empty() {
            continue;
        }
        let mut parts = line.splitn(2, ':');
        let (Some(name), Some(value)) = (parts.next(), parts.next()) else {
            return Err(format!("请求头第 {line_no} 行格式无效（应为「名称: 值」）"));
        };
        let name = name.trim();
        let name_parsed = reqwest::header::HeaderName::from_bytes(name.as_bytes())
            .map_err(|_| format!("请求头第 {line_no} 行名称无效"))?;
        if !seen.insert(name.to_ascii_lowercase()) {
            return Err(format!("请求头第 {line_no} 行名称重复"));
        }
        let value_parsed = reqwest::header::HeaderValue::from_str(value.trim())
            .map_err(|_| format!("请求头第 {line_no} 行的值无效"))?;
        parsed.push((name_parsed, value_parsed));
    }
    Ok(parsed)
}

/// 自定义 Webhook：POST JSON，Body 模板支持 {title} / {content} / {time}，Headers 每行 "名称: 值"
fn custom_webhook_request(
    client: &reqwest::Client,
    config: &Webhook,
    title: &str,
    content: &str,
) -> Result<reqwest::Request, String> {
    let url = config.url.trim();
    let body_template = &config.body;
    if url.is_empty() || body_template.trim().is_empty() {
        return Err("Webhook 地址或请求体模板为空".to_string());
    }
    ensure_http_url(url)?;
    let now = chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string();
    let body = render_custom_body(body_template, title, content, &now)?;
    let headers = parse_custom_headers(&config.headers)?;

    let mut request = client.post(url).body(body);
    request = request.header(reqwest::header::CONTENT_TYPE, "application/json");
    for (name, value) in headers {
        request = request.header(name, value);
    }

    request
        .build()
        .map_err(|_| "Webhook 请求配置无效".to_string())
}

pub(super) async fn send_webhook(
    config: &Webhook,
    title: &str,
    content: &str,
    deadline: Deadline,
    progress: &Progress,
) -> Result<(), Failure> {
    let operation = NotificationOperation::CustomWebhook;
    let client = delivery_client(progress, operation)?;
    let url = config.url.trim();
    ensure_http_url(url).map_err(|error| (DeliveryCode::InvalidUrl, error))?;
    let request = custom_webhook_request(&client, config, title, content)
        .map_err(|error| (DeliveryCode::InvalidConfig, error))?;
    {
        let mut progress = progress.lock().unwrap_or_else(|e| e.into_inner());
        progress.prepare(1, 1, DeliveryPhase::Connect);
    }
    let response = send_request(
        operation,
        &client,
        request,
        request_deadline(deadline),
        progress,
    )
    .await?;
    let mut progress = progress.lock().unwrap_or_else(|e| e.into_inner());
    if response.status().is_success() {
        progress.accept();
        Ok(())
    } else {
        // A Webhook rejection is scoped to HTTP status, independently of downstream delivery.
        Err((
            DeliveryCode::WebhookHttpError,
            status_error(response.status()),
        ))
    }
}
