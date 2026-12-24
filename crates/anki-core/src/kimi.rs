use std::sync::OnceLock;
use std::time::Duration;

use regex::Regex;
use reqwest::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION, CONTENT_TYPE, USER_AGENT};
use serde_json::{json, Value};

use crate::models::{AppSettingsInternal, CoreError, CoreResult, KimiTestResult};

#[derive(Debug, Clone)]
pub struct LlmReply {
    pub content: String,
    pub finish_reason: String,
}

/// One client for the whole run, so only the first question waits for the connection.
fn build_client() -> CoreResult<reqwest::Client> {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(CoreError::from)?;
    Ok(CLIENT.get_or_init(|| client).clone())
}

fn build_headers(settings: &AppSettingsInternal) -> CoreResult<HeaderMap> {
    let mut headers = HeaderMap::new();
    headers.insert(CONTENT_TYPE, HeaderValue::from_static("application/json"));
    let auth_val = HeaderValue::from_str(&format!("Bearer {}", settings.kimi_api_key.trim()))
        .map_err(|_| CoreError::Validation("API Key 含有非法字符，请重新粘贴。".into()))?;
    headers.insert(AUTHORIZATION, auth_val);

    if settings.kimi_base_url.contains("api.kimi.com/coding") {
        headers.insert(USER_AGENT, HeaderValue::from_static("claude-code/1.0"));
        headers.insert(
            HeaderName::from_static("x-client-name"),
            HeaderValue::from_static("claude-code"),
        );
    }
    Ok(headers)
}

fn normalize_base(raw: &str) -> String {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty() {
        "https://api.kimi.com/coding/v1".to_string()
    } else {
        trimmed.to_string()
    }
}

pub async fn call_kimi_reply(
    settings: &AppSettingsInternal,
    messages: &[(String, String)],
    temperature: f32,
    max_tokens: u32,
) -> CoreResult<LlmReply> {
    call_kimi(settings, messages, temperature, max_tokens, false).await
}

/// For short judgements while the learner waits: the coding models answer without thinking first.
pub async fn call_kimi_quick(
    settings: &AppSettingsInternal,
    messages: &[(String, String)],
    max_tokens: u32,
) -> CoreResult<LlmReply> {
    call_kimi(settings, messages, 0.2, max_tokens, true).await
}

async fn call_kimi(
    settings: &AppSettingsInternal,
    messages: &[(String, String)],
    temperature: f32,
    max_tokens: u32,
    quick: bool,
) -> CoreResult<LlmReply> {
    if settings.kimi_api_key.trim().is_empty() {
        return Err(CoreError::Validation(
            "尚未填写 Kimi Code 套餐密钥，请先到左侧「设置 · Kimi Code」中填入 API Key。".into(),
        ));
    }

    let base = normalize_base(&settings.kimi_base_url);
    let model = if settings.kimi_model.trim().is_empty() {
        "kimi-for-coding-highspeed"
    } else {
        settings.kimi_model.trim()
    };
    let is_kimi_coding = base.contains("api.kimi.com/coding")
        || model.starts_with("kimi-for-coding")
        || model.starts_with("k3");
    let no_thinking = quick && is_kimi_coding;
    // The service refuses any other temperature for these models.
    let effective_temp = match (is_kimi_coding, no_thinking) {
        (true, true) => 0.6,
        (true, false) => 1.0,
        _ => temperature,
    };
    let effective_max_tokens = if is_kimi_coding {
        max_tokens.max(1536)
    } else {
        max_tokens
    };
    let client = build_client()?;
    let mut headers = build_headers(settings)?;

    let is_anthropic = base.ends_with("/coding") || base.ends_with("/anthropic");
    if is_anthropic {
        let key_hdr = HeaderValue::from_str(settings.kimi_api_key.trim())
            .map_err(|_| CoreError::Validation("API Key 格式无效。".into()))?;
        headers.insert(HeaderName::from_static("x-api-key"), key_hdr);
        headers.insert(
            HeaderName::from_static("anthropic-version"),
            HeaderValue::from_static("2023-06-01"),
        );

        let system_text: String = messages
            .iter()
            .filter(|(r, _)| r == "system")
            .map(|(_, c)| c.as_str())
            .collect::<Vec<_>>()
            .join("\n\n");
        let user_msgs: Vec<Value> = messages
            .iter()
            .filter(|(r, _)| r != "system")
            .map(|(r, c)| json!({ "role": r, "content": c }))
            .collect();

        let mut payload = json!({
            "model": model,
            "max_tokens": effective_max_tokens,
            "temperature": effective_temp,
            "messages": user_msgs,
        });
        if !system_text.is_empty() {
            payload["system"] = json!(system_text);
        }
        if no_thinking {
            payload["thinking"] = json!({ "type": "disabled" });
        }

        let res = client
            .post(format!("{}/v1/messages", base))
            .headers(headers)
            .json(&payload)
            .send()
            .await?;

        if !res.status().is_success() {
            let status = res.status().as_u16();
            let body = res.text().await.unwrap_or_default();
            let preview: String = body.chars().take(220).collect();
            return Err(CoreError::External(format!(
                "Kimi 接口返回 {}：{}",
                status, preview
            )));
        }

        let v: Value = res.json().await?;
        let finish_reason = v
            .get("stop_reason")
            .and_then(|x| x.as_str())
            .unwrap_or("stop")
            .to_string();
        let text = v
            .get("content")
            .and_then(|c| c.as_array())
            .map(|arr| {
                arr.iter()
                    .filter(|item| item.get("type").and_then(|t| t.as_str()) == Some("text"))
                    .filter_map(|item| item.get("text").and_then(|t| t.as_str()))
                    .collect::<Vec<_>>()
                    .join("\n")
            })
            .unwrap_or_default()
            .trim()
            .to_string();

        if text.is_empty() {
            return Err(CoreError::External(format!(
                "Kimi 返回了空回复（stop_reason={}），请精简段落后重试。",
                finish_reason
            )));
        }
        return Ok(LlmReply {
            content: text,
            finish_reason,
        });
    }

    let msgs_json: Vec<Value> = messages
        .iter()
        .map(|(r, c)| json!({ "role": r, "content": c }))
        .collect();
    let mut payload = json!({
        "model": model,
        "temperature": effective_temp,
        "max_tokens": effective_max_tokens,
        "messages": msgs_json,
    });
    if no_thinking {
        payload["thinking"] = json!({ "type": "disabled" });
    }

    let res = client
        .post(format!("{}/chat/completions", base))
        .headers(headers)
        .json(&payload)
        .send()
        .await?;

    if !res.status().is_success() {
        let status = res.status().as_u16();
        let body = res.text().await.unwrap_or_default();
        let preview: String = body.chars().take(220).collect();
        return Err(CoreError::External(format!(
            "Kimi 接口返回 {}：{}",
            status, preview
        )));
    }

    let v: Value = res.json().await?;
    let finish_reason = v
        .pointer("/choices/0/finish_reason")
        .and_then(|x| x.as_str())
        .unwrap_or("stop")
        .to_string();
    let text = v
        .pointer("/choices/0/message/content")
        .and_then(|x| x.as_str())
        .unwrap_or("")
        .trim()
        .to_string();

    if text.is_empty() {
        return Err(CoreError::External(format!(
            "Kimi 返回了空回复（finish_reason={}），请稍后重试。",
            finish_reason
        )));
    }
    Ok(LlmReply {
        content: text,
        finish_reason,
    })
}

pub async fn call_kimi_chat(
    settings: &AppSettingsInternal,
    messages: &[(String, String)],
    temperature: f32,
    max_tokens: u32,
) -> CoreResult<String> {
    Ok(call_kimi_reply(settings, messages, temperature, max_tokens)
        .await?
        .content)
}

pub async fn test_kimi_connection(settings: &AppSettingsInternal) -> KimiTestResult {
    if settings.kimi_api_key.trim().is_empty() {
        return KimiTestResult {
            ok: false,
            models: Vec::new(),
            message: "请先输入 Kimi Code 套餐的 API Key。".into(),
        };
    }

    let base = normalize_base(&settings.kimi_base_url);
    let Ok(client) = reqwest::Client::builder()
        .timeout(Duration::from_secs(12))
        .build()
    else {
        return KimiTestResult {
            ok: false,
            models: Vec::new(),
            message: "无法初始化网络客户端。".into(),
        };
    };

    let Ok(headers) = build_headers(settings) else {
        return KimiTestResult {
            ok: false,
            models: Vec::new(),
            message: "API Key 含有非法字符。".into(),
        };
    };

    let models_url = if base.ends_with("/v1") {
        format!("{}/models", base)
    } else {
        format!("{}/v1/models", base)
    };

    if let Ok(res) = client.get(&models_url).headers(headers).send().await {
        if res.status().is_success() {
            if let Ok(v) = res.json::<Value>().await {
                let models: Vec<String> = v
                    .get("data")
                    .and_then(|d| d.as_array())
                    .map(|arr| {
                        arr.iter()
                            .filter_map(|m| m.get("id").and_then(|id| id.as_str()).map(String::from))
                            .collect()
                    })
                    .unwrap_or_default();
                let msg = if models.is_empty() {
                    "连接成功，接口鉴权已通过。".to_string()
                } else {
                    format!("连接成功，检测到 {} 个可用模型。", models.len())
                };
                return KimiTestResult {
                    ok: true,
                    models,
                    message: msg,
                };
            }
        }
    }

    let probe = vec![("user".to_string(), "回复 OK 两字即可".to_string())];
    match call_kimi_chat(settings, &probe, 1.0, 1024).await {
        Ok(reply) => {
            let short: String = reply.chars().take(20).collect();
            KimiTestResult {
                ok: true,
                models: vec![settings.kimi_model.clone()],
                message: format!("对话测试成功（回复：{}）。", short),
            }
        }
        Err(e) => KimiTestResult {
            ok: false,
            models: Vec::new(),
            message: e.to_string(),
        },
    }
}

pub fn extract_json_value(raw: &str) -> Option<Value> {
    let trimmed = raw.trim();
    if let Ok(v) = serde_json::from_str::<Value>(trimmed) {
        return Some(v);
    }
    let fence_re = Regex::new(r"(?is)```(?:json)?\s*([\s\S]*?)```").ok()?;
    for caps in fence_re.captures_iter(trimmed) {
        if let Some(m) = caps.get(1) {
            if let Ok(v) = serde_json::from_str::<Value>(m.as_str().trim()) {
                return Some(v);
            }
        }
    }
    // Strict balanced-brace scan from first '{' or '['
    let bytes = trimmed.as_bytes();
    for (start_idx, &b) in bytes.iter().enumerate() {
        if b != b'{' && b != b'[' {
            continue;
        }
        let mut depth = 0i32;
        let mut in_str = false;
        let mut escaped = false;
        for (i, &c) in bytes.iter().enumerate().skip(start_idx) {
            if in_str {
                if escaped {
                    escaped = false;
                } else if c == b'\\' {
                    escaped = true;
                } else if c == b'"' {
                    in_str = false;
                }
                continue;
            }
            match c {
                b'"' => in_str = true,
                b'{' | b'[' => depth += 1,
                b'}' | b']' => {
                    depth -= 1;
                    if depth == 0 {
                        if let Ok(v) = serde_json::from_str::<Value>(&trimmed[start_idx..=i]) {
                            return Some(v);
                        }
                        break;
                    }
                }
                _ => {}
            }
        }
    }
    None
}

pub fn extract_text_from_pdf_bytes(bytes: &[u8]) -> CoreResult<String> {
    let text = pdf_extract::extract_text_from_mem(bytes)
        .map_err(|e| CoreError::External(format!("解析 PDF 失败：{}", e)))?;
    let cleaned = Regex::new(r"\n{3,}")
        .unwrap()
        .replace_all(text.trim(), "\n\n")
        .into_owned();
    if cleaned.is_empty() {
        return Err(CoreError::Validation(
            "这份 PDF 没有可提取的文字层（可能是纯扫描图片版 PDF）。".into(),
        ));
    }
    Ok(cleaned)
}
