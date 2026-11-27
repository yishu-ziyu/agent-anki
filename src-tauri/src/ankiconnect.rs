use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};

use anki_core::{workspace::BatchCardInput, AppSettingsInternal, Workspace};
use axum::body::Body;
use axum::extract::{DefaultBodyLimit, State};
use axum::http::{header, HeaderMap, HeaderValue, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::post;
use axum::Router;
use base64::Engine as _;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;
use tokio::net::TcpListener;
use tokio::sync::oneshot;

const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AnkiConnectConfig {
    pub enabled: bool,
    pub port: u16,
    pub api_key: String,
    pub allowed_origins: Vec<String>,
}

impl AnkiConnectConfig {
    pub fn from_settings(s: &AppSettingsInternal) -> Self {
        let origins = s
            .anki_connect_origins
            .split(|c: char| c == ',' || c == '\n' || c.is_whitespace())
            .map(str::trim)
            .filter(|o| !o.is_empty() && *o != "*" && !o.eq_ignore_ascii_case("null"))
            .map(|o| o.trim_end_matches('/').to_string())
            .collect();
        Self {
            enabled: s.anki_connect_enabled,
            port: s.anki_connect_port.max(1024),
            api_key: s.anki_connect_api_key.trim().to_string(),
            allowed_origins: origins,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AnkiConnectStatus {
    pub enabled: bool,
    pub running: bool,
    pub bind_addr: Option<String>,
    pub last_error: Option<String>,
}

struct RunningBridge {
    config: AnkiConnectConfig,
    shutdown_tx: oneshot::Sender<()>,
}

pub struct AnkiConnectManager {
    running: tokio::sync::Mutex<Option<RunningBridge>>,
    status: Arc<Mutex<AnkiConnectStatus>>,
}

impl AnkiConnectManager {
    pub fn new() -> Self {
        Self {
            running: tokio::sync::Mutex::new(None),
            status: Arc::new(Mutex::new(AnkiConnectStatus {
                enabled: false,
                running: false,
                bind_addr: None,
                last_error: None,
            })),
        }
    }

    pub fn status(&self) -> AnkiConnectStatus {
        self.status.lock().unwrap().clone()
    }

    pub async fn apply_config(
        &self,
        ws: Arc<Workspace>,
        cfg: AnkiConnectConfig,
    ) -> AnkiConnectStatus {
        let mut guard = self.running.lock().await;
        if let Some(ref cur) = *guard {
            if cur.config == cfg {
                return self.status();
            }
        }
        if let Some(prev) = guard.take() {
            let _ = prev.shutdown_tx.send(());
            tokio::time::sleep(std::time::Duration::from_millis(60)).await;
        }

        if !cfg.enabled {
            let next = AnkiConnectStatus {
                enabled: false,
                running: false,
                bind_addr: None,
                last_error: None,
            };
            *self.status.lock().unwrap() = next.clone();
            return next;
        }

        let addr = SocketAddr::new(IpAddr::V4(Ipv4Addr::LOCALHOST), cfg.port);
        let listener = match TcpListener::bind(addr).await {
            Ok(l) => l,
            Err(e) => {
                let next = AnkiConnectStatus {
                    enabled: true,
                    running: false,
                    bind_addr: Some(addr.to_string()),
                    last_error: Some(format!("绑定 {} 失败：{}", addr, e)),
                };
                *self.status.lock().unwrap() = next.clone();
                return next;
            }
        };

        let (tx, rx) = oneshot::channel::<()>();
        let state = Arc::new(BridgeState {
            ws,
            port: cfg.port,
            api_key_hash: if cfg.api_key.is_empty() {
                None
            } else {
                Some(sha256_bytes(cfg.api_key.as_bytes()))
            },
            allowed_origins: cfg.allowed_origins.clone(),
        });

        let router = build_router(state);
        let status_ref = self.status.clone();
        tokio::spawn(async move {
            let res = axum::serve(listener, router)
                .with_graceful_shutdown(async {
                    let _ = rx.await;
                })
                .await;
            if let Err(e) = res {
                if let Ok(mut st) = status_ref.lock() {
                    st.running = false;
                    st.last_error = Some(format!("AnkiConnect 服务异常退出：{}", e));
                }
            }
        });

        let next = AnkiConnectStatus {
            enabled: true,
            running: true,
            bind_addr: Some(addr.to_string()),
            last_error: None,
        };
        *self.status.lock().unwrap() = next.clone();
        *guard = Some(RunningBridge {
            config: cfg,
            shutdown_tx: tx,
        });
        next
    }
}

struct BridgeState {
    ws: Arc<Workspace>,
    port: u16,
    api_key_hash: Option<[u8; 32]>,
    allowed_origins: Vec<String>,
}

fn sha256_bytes(data: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(data);
    let out = h.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

fn build_router(state: Arc<BridgeState>) -> Router {
    Router::new()
        .route("/", post(handle_rpc).options(handle_options))
        .layer(DefaultBodyLimit::max(MAX_BODY_BYTES))
        .with_state(state)
}

fn validate_host(headers: &HeaderMap, port: u16) -> bool {
    let hosts: Vec<&str> = headers
        .get_all(header::HOST)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    // Reject missing or duplicate Host headers (DNS rebinding & smuggling defense)
    if hosts.len() != 1 {
        return false;
    }
    let h = hosts[0].trim().to_ascii_lowercase();
    h == format!("127.0.0.1:{}", port) || h == format!("localhost:{}", port)
}

fn match_allowed_origin(origin: &str, allowed: &[String]) -> bool {
    let o = origin.trim().trim_end_matches('/');
    if o.is_empty() || o == "*" || o.eq_ignore_ascii_case("null") {
        return false;
    }
    for rule in allowed {
        let r = rule.trim().trim_end_matches('/');
        if r.is_empty() || r == "*" || r.eq_ignore_ascii_case("null") {
            continue;
        }
        if o.eq_ignore_ascii_case(r) {
            return true;
        }
        // Allow http://localhost or http://127.0.0.1 with an explicit numeric port suffix
        if let Some(rest) = o.strip_prefix(r) {
            if let Some(port_str) = rest.strip_prefix(':') {
                if !port_str.is_empty() && port_str.bytes().all(|b| b.is_ascii_digit()) {
                    return true;
                }
            }
        }
    }
    false
}

fn check_origin(headers: &HeaderMap, allowed: &[String]) -> Result<Option<String>, StatusCode> {
    let origins: Vec<&str> = headers
        .get_all(header::ORIGIN)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .collect();
    if origins.is_empty() {
        return Ok(None);
    }
    if origins.len() > 1 {
        return Err(StatusCode::FORBIDDEN);
    }
    let origin = origins[0].trim();
    if match_allowed_origin(origin, allowed) {
        Ok(Some(origin.to_string()))
    } else {
        Err(StatusCode::FORBIDDEN)
    }
}

fn with_cors_headers(mut resp: Response, matched_origin: Option<&str>) -> Response {
    let h = resp.headers_mut();
    h.insert(
        header::VARY,
        HeaderValue::from_static("Origin, Access-Control-Request-Method"),
    );
    h.insert(
        header::X_CONTENT_TYPE_OPTIONS,
        HeaderValue::from_static("nosniff"),
    );
    if let Some(orig) = matched_origin {
        if let Ok(val) = HeaderValue::from_str(orig) {
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
            h.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("POST, OPTIONS"),
            );
            h.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("Content-Type"),
            );
        }
    }
    resp
}

async fn handle_options(
    State(state): State<Arc<BridgeState>>,
    headers: HeaderMap,
) -> Response {
    if !validate_host(&headers, state.port) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match check_origin(&headers, &state.allowed_origins) {
        Ok(matched) => with_cors_headers(StatusCode::NO_CONTENT.into_response(), matched.as_deref()),
        Err(code) => code.into_response(),
    }
}

#[derive(Debug, Deserialize)]
struct AnkiConnectRequest {
    action: String,
    #[serde(default)]
    version: Option<u8>,
    #[serde(default)]
    params: Option<Value>,
    #[serde(default)]
    key: Option<String>,
}

fn ac_ok(result: Value) -> Value {
    json!({ "result": result, "error": Value::Null })
}

fn ac_err(msg: impl Into<String>) -> Value {
    json!({ "result": Value::Null, "error": msg.into() })
}

fn json_response(status: StatusCode, body: Value, origin: Option<&str>) -> Response {
    let resp = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(body.to_string()))
        .unwrap();
    with_cors_headers(resp, origin)
}

fn normalize_bridge_deck(deck_name: &str) -> String {
    let trimmed = deck_name.trim();
    if trimmed.is_empty() {
        return "inbox".into();
    }
    trimmed.replace("::", "/")
}

fn html_to_plain_markdown(raw: &str) -> String {
    let mut s = raw
        .replace("\r\n", "\n")
        .replace("<br />", "\n")
        .replace("<br/>", "\n")
        .replace("<br>", "\n")
        .replace("</div>", "\n")
        .replace("</p>", "\n");
    // Convert Anki [sound:filename] references to Agent Anki [音频: filename]
    let sound_re = regex::Regex::new(r"\[sound:([^\]]+)\]").unwrap();
    s = sound_re.replace_all(&s, "[音频: $1]").to_string();
    // Convert <img src="..."> tags to Markdown image syntax
    let img_re = regex::Regex::new(r#"(?is)<img\b[^>]*src\s*=\s*["']([^"']+)["'][^>]*>"#).unwrap();
    s = img_re
        .replace_all(&s, |caps: &regex::Captures| {
            let src = caps[1].trim();
            if src.starts_with("anki-media://") || src.starts_with("http://") || src.starts_with("https://") {
                format!("![图片]({})", src)
            } else {
                format!("![图片](anki-media://localhost/{})", src.trim_start_matches('/'))
            }
        })
        .to_string();
    let tag_re = regex::Regex::new(r"(?is)<[^>]+>").unwrap();
    s = tag_re.replace_all(&s, "").to_string();
    s.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .trim()
        .to_string()
}

fn parse_note_to_batch_input(note: &Value) -> Result<BatchCardInput, String> {
    let deck_raw = note
        .get("deckName")
        .and_then(|v| v.as_str())
        .unwrap_or("inbox");
    let deck_id = normalize_bridge_deck(deck_raw);
    let fields = note
        .get("fields")
        .and_then(|v| v.as_object())
        .ok_or_else(|| "note.fields 必须是对象".to_string())?;

    let pick = |keys: &[&str]| -> Option<(String, String)> {
        for k in keys {
            if let Some(v) = fields.get(*k).and_then(|x| x.as_str()) {
                let cleaned = html_to_plain_markdown(v);
                if !cleaned.is_empty() {
                    return Some(((*k).to_string(), cleaned));
                }
            }
        }
        None
    };

    let q_pick = pick(&["Front", "Question", "Expression", "Sentence", "Word", "Text"]);
    let mut used_q_key = q_pick.as_ref().map(|(k, _)| k.clone());
    let mut question = q_pick.map(|(_, v)| v);

    let a_pick = pick(&["Back", "Answer", "Meaning", "Glossary", "Definition", "Extra"]);
    let mut answer = a_pick.map(|(_, v)| v);
    let hint = pick(&["Hint", "Reading", "Note", "Notes"]).map(|(_, v)| v);

    // Fallback to distinct non-empty fields for custom note types, never duplicating the question field
    if question.is_none() || answer.is_none() {
        for (k, v) in fields {
            if used_q_key.as_deref() == Some(k.as_str()) {
                continue;
            }
            let Some(raw) = v.as_str() else {
                continue;
            };
            let cleaned = html_to_plain_markdown(raw);
            if cleaned.is_empty() {
                continue;
            }
            if question.is_none() {
                used_q_key = Some(k.clone());
                question = Some(cleaned);
            } else if answer.is_none() {
                answer = Some(cleaned);
                break;
            }
        }
    }

    let q = question.ok_or_else(|| "note.fields 缺少正面问题字段".to_string())?;
    let a = answer.ok_or_else(|| "note.fields 缺少背面答案字段".to_string())?;
    let tags_source = note
        .get("tags")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|t| t.as_str())
                .map(str::trim)
                .filter(|t| !t.is_empty())
                .collect::<Vec<_>>()
                .join(", ")
        })
        .filter(|s| !s.is_empty())
        .map(|s| format!("AnkiConnect ({})", s))
        .or_else(|| Some("AnkiConnect".into()));

    Ok(BatchCardInput {
        deck_id,
        deck_title: None,
        question: q,
        answer: a,
        hint,
        source: tags_source,
    })
}

async fn handle_rpc(
    State(state): State<Arc<BridgeState>>,
    method: Method,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> Response {
    if method != Method::POST {
        return StatusCode::METHOD_NOT_ALLOWED.into_response();
    }
    if !validate_host(&headers, state.port) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let matched_origin = match check_origin(&headers, &state.allowed_origins) {
        Ok(o) => o,
        Err(code) => return code.into_response(),
    };

    let req: AnkiConnectRequest = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(_) => {
            return json_response(
                StatusCode::BAD_REQUEST,
                ac_err("invalid JSON payload"),
                matched_origin.as_deref(),
            );
        }
    };

    if let Some(ver) = req.version {
        if ver != 6 {
            return json_response(
                StatusCode::OK,
                ac_err("only AnkiConnect API version 6 is supported"),
                matched_origin.as_deref(),
            );
        }
    }

    if let Some(expected_hash) = state.api_key_hash {
        let provided = req.key.as_deref().unwrap_or("");
        let provided_hash = sha256_bytes(provided.as_bytes());
        if !bool::from(provided_hash.ct_eq(&expected_hash)) {
            return json_response(
                StatusCode::OK,
                ac_err("valid api key must be provided"),
                matched_origin.as_deref(),
            );
        }
    }

    let params = req.params.unwrap_or_else(|| json!({}));
    let out = match req.action.as_str() {
        "version" => ac_ok(json!(6)),

        "deckNames" => match state.ws.get_overview() {
            Ok(ov) => {
                let names: Vec<String> = ov
                    .decks
                    .into_iter()
                    .map(|d| d.deck_id.replace('/', "::"))
                    .collect();
                ac_ok(json!(names))
            }
            Err(e) => ac_err(e.to_string()),
        },

        "modelNames" => ac_ok(json!(["Basic", "Cloze"])),

        "storeMediaFile" => {
            if params.get("path").is_some() || params.get("url").is_some() {
                ac_err("storeMediaFile only accepts base64 data (path and url are disabled for security)")
            } else if let Some(b64) = params.get("data").and_then(|v| v.as_str()) {
                match base64::engine::general_purpose::STANDARD.decode(b64.trim()) {
                    Ok(raw) => match state.ws.store_media(&raw) {
                        Ok((_, media_ref)) => ac_ok(json!(media_ref.file_name)),
                        Err(e) => ac_err(e.to_string()),
                    },
                    Err(_) => ac_err("invalid base64 data"),
                }
            } else {
                ac_err("missing required base64 field 'data'")
            }
        }

        "addNote" => match params.get("note") {
            Some(note) => match parse_note_to_batch_input(note) {
                Ok(item) => match state.ws.add_cards_batch(&[item]) {
                    Ok(mut created) if !created.is_empty() => {
                        let c = created.remove(0);
                        match state.ws.get_or_create_bridge_note_id(&c.card.id) {
                            Ok(nid) => ac_ok(json!(nid)),
                            Err(e) => ac_err(e.to_string()),
                        }
                    }
                    Ok(_) => ac_err("failed to create card"),
                    Err(e) => ac_err(e.to_string()),
                },
                Err(msg) => ac_err(msg),
            },
            None => ac_err("missing params.note"),
        },

        "addNotes" => match params.get("notes").and_then(|v| v.as_array()) {
            Some(notes) => {
                let mut parsed = Vec::with_capacity(notes.len());
                let mut parse_err = None;
                for (i, n) in notes.iter().enumerate() {
                    match parse_note_to_batch_input(n) {
                        Ok(item) => parsed.push(item),
                        Err(e) => {
                            parse_err = Some(format!("notes[{}]: {}", i, e));
                            break;
                        }
                    }
                }
                if let Some(err) = parse_err {
                    ac_err(err)
                } else {
                    match state.ws.add_cards_batch(&parsed) {
                        Ok(created) => {
                            let mut ids = Vec::with_capacity(created.len());
                            for c in created {
                                match state.ws.get_or_create_bridge_note_id(&c.card.id) {
                                    Ok(nid) => ids.push(nid),
                                    Err(e) => {
                                        return json_response(
                                            StatusCode::OK,
                                            ac_err(e.to_string()),
                                            matched_origin.as_deref(),
                                        );
                                    }
                                }
                            }
                            ac_ok(json!(ids))
                        }
                        Err(e) => ac_err(e.to_string()),
                    }
                }
            }
            None => ac_err("missing params.notes array"),
        },

        "findNotes" => {
            let query = params
                .get("query")
                .and_then(|v| v.as_str())
                .unwrap_or("")
                .trim();
            let ids_res: Result<Vec<String>, String> = if query.is_empty() {
                state
                    .ws
                    .get_cards(None, "all")
                    .map(|cards| cards.into_iter().map(|c| c.card.id).collect())
                    .map_err(|e| e.to_string())
            } else if let Some(rest) = query.strip_prefix("deck:") {
                let deck_id = normalize_bridge_deck(rest.trim_matches('"'));
                state
                    .ws
                    .get_cards(Some(&deck_id), "all")
                    .map(|cards| cards.into_iter().map(|c| c.card.id).collect())
                    .map_err(|e| e.to_string())
            } else {
                state
                    .ws
                    .search_cards(query, 200)
                    .map(|hits| hits.into_iter().map(|h| h.card_id).collect())
                    .map_err(|e| e.to_string())
            };
            match ids_res {
                Ok(card_ids) => {
                    let mut note_ids = Vec::with_capacity(card_ids.len());
                    for cid in card_ids {
                        if let Ok(nid) = state.ws.get_or_create_bridge_note_id(&cid) {
                            note_ids.push(nid);
                        }
                    }
                    ac_ok(json!(note_ids))
                }
                Err(e) => ac_err(e),
            }
        }

        "sync" => match state.ws.sync_now().await {
            Ok(_) => ac_ok(Value::Null),
            Err(e) => ac_err(e.to_string()),
        },

        other => ac_err(format!("unsupported action: {}", other)),
    };

    json_response(StatusCode::OK, out, matched_origin.as_deref())
}
