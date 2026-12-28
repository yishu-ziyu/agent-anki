mod apkg;
use std::fs;
use std::io::{Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::sync::Arc;
use std::time::Duration;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
mod ankiconnect;
#[cfg(target_os = "macos")]
mod vision;

use anki_core::{
    find_desktop_root,
    drill::{DrillPlan, DrillTask, DrillVerdict},
    lecture::{Lecture, LectureMark, QuestionDraft},
    media::{mime_from_ext, resolve_safe_media_path},
    AnkiImportResult, CardWithState, CurateLoopResult, DraftCard, FsrsOptimizationReport,
    KimiTestResult, OcclusionMask, PluginSummary, PublicSettings, RawDeckPayload, ReviewRating,
    SaveRawResult, SearchHit, SettingsPatch, SplitCardInput, SplitCardResult, StoredMediaRef,
    StudyStatsPayload, SyncReport, TutorMessage, TutorResponse, UndoResult, Workspace,
    WorkspaceOverview, IS_TRIAL,
};
use notify::{EventKind, RecursiveMode, Watcher};
use serde::Serialize;
use tauri::{Emitter, Manager, State};

#[cfg(not(any(target_os = "android", target_os = "ios")))]
use ankiconnect::{AnkiConnectConfig, AnkiConnectManager, AnkiConnectStatus};

#[cfg(any(target_os = "android", target_os = "ios"))]
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct AnkiConnectStatus {
    enabled: bool,
    running: bool,
    bind_addr: Option<String>,
    last_error: Option<String>,
}

struct AppState {
    ws: Arc<Workspace>,
    app_home_url: String,
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    bridge: Arc<AnkiConnectManager>,
}

const BLANK_RECOVERY_JS: &str = r#"(function () {
  try {
    if (document.readyState !== 'complete') return;
    var root = document.getElementById('root');
    if (root && root.childElementCount > 0) return;
    var now = Date.now();
    var last = Number(sessionStorage.getItem('aa:autoReloadAt') || '0');
    if (now - last < 8000) return;
    sessionStorage.setItem('aa:autoReloadAt', String(now));
    window.location.reload();
  } catch (_) {}
})();"#;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PdfIngestResult {
    extracted_chars: usize,
    result: CurateLoopResult,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct DeckCreatedResult {
    deck_id: String,
    file_path: String,
}

fn err_str(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn resolve_workspace_root(app: &tauri::AppHandle) -> PathBuf {
    if let Ok(env_root) = std::env::var("AGENT_ANKI_ROOT") {
        if !env_root.trim().is_empty() {
            return PathBuf::from(env_root);
        }
    }
    // Use the project folder on the Desktop when it holds decks, so the app shares cards with the CLI & external Agents
    if let Some(home) = std::env::var("HOME").ok().filter(|_| !IS_TRIAL) {
        if let Some(root) = find_desktop_root(Path::new(&home)) {
            return root;
        }
    }
    app.path()
        .app_data_dir()
        .unwrap_or_else(|_| PathBuf::from("."))
}

#[tauri::command]
fn get_overview(state: State<'_, AppState>) -> Result<WorkspaceOverview, String> {
    state.ws.get_overview().map_err(err_str)
}

#[tauri::command]
fn get_cards(
    state: State<'_, AppState>,
    deck_id: Option<String>,
    mode: Option<String>,
) -> Result<Vec<CardWithState>, String> {
    state
        .ws
        .get_cards(deck_id.as_deref(), mode.as_deref().unwrap_or("all"))
        .map_err(err_str)
}

#[tauri::command]
fn search_cards(state: State<'_, AppState>, query: String) -> Result<Vec<SearchHit>, String> {
    state.ws.search_cards(&query, 30).map_err(err_str)
}

#[tauri::command]
fn review_card(
    state: State<'_, AppState>,
    card_id: String,
    rating: ReviewRating,
    duration_ms: i64,
) -> Result<CardWithState, String> {
    state
        .ws
        .review_card(&card_id, rating, duration_ms)
        .map_err(err_str)
}

#[tauri::command]
fn undo_last_review(state: State<'_, AppState>) -> Result<Option<UndoResult>, String> {
    state.ws.undo_last_review().map_err(err_str)
}

#[tauri::command]
fn create_deck(
    state: State<'_, AppState>,
    deck_id: String,
    title: String,
) -> Result<DeckCreatedResult, String> {
    let (id, path) = state.ws.create_deck(&deck_id, &title).map_err(err_str)?;
    Ok(DeckCreatedResult {
        deck_id: id,
        file_path: path,
    })
}

#[tauri::command]
fn add_card(
    state: State<'_, AppState>,
    deck_id: String,
    deck_title: Option<String>,
    question: String,
    answer: String,
    hint: Option<String>,
    source: Option<String>,
) -> Result<CardWithState, String> {
    state
        .ws
        .add_card(
            &deck_id,
            deck_title.as_deref(),
            &question,
            &answer,
            hint.as_deref(),
            source.as_deref(),
            Vec::new(),
        )
        .map_err(err_str)
}

#[tauri::command]
fn add_covered_sentence(
    state: State<'_, AppState>,
    deck_id: String,
    before: String,
    target: String,
    after: String,
) -> Result<CardWithState, String> {
    state
        .ws
        .add_covered_sentence(&deck_id, &before, &target, &after)
        .map_err(err_str)
}

#[tauri::command]
async fn critique_covered_sentence(
    state: State<'_, AppState>,
    before: String,
    target: String,
    after: String,
) -> Result<anki_core::agent::CardCritique, String> {
    state
        .ws
        .critique_covered_sentence(&before, &target, &after)
        .await
        .map_err(err_str)
}

#[tauri::command]
fn update_card(
    state: State<'_, AppState>,
    card_id: String,
    question: Option<String>,
    answer: Option<String>,
    hint: Option<String>,
    source: Option<String>,
    depends: Option<Vec<String>>,
) -> Result<CardWithState, String> {
    state
        .ws
        .update_card(&card_id, question, answer, hint, source, depends)
        .map_err(err_str)
}

#[tauri::command]
fn delete_card(state: State<'_, AppState>, card_id: String) -> Result<bool, String> {
    state.ws.delete_card(&card_id).map_err(err_str)
}

#[tauri::command]
fn restore_card(state: State<'_, AppState>, card_id: String) -> Result<CardWithState, String> {
    state.ws.restore_card(&card_id).map_err(err_str)
}

#[tauri::command]
fn get_deck_raw(state: State<'_, AppState>, deck_id: String) -> Result<RawDeckPayload, String> {
    state.ws.get_deck_raw_markdown(&deck_id).map_err(err_str)
}

#[tauri::command]
fn save_deck_raw(
    state: State<'_, AppState>,
    deck_id: String,
    content: String,
    expected_hash: Option<String>,
) -> Result<SaveRawResult, String> {
    state
        .ws
        .save_deck_raw_markdown(&deck_id, &content, expected_hash.as_deref())
        .map_err(err_str)
}

#[tauri::command]
fn import_anki(
    state: State<'_, AppState>,
    collection_path: Option<String>,
) -> Result<AnkiImportResult, String> {
    state
        .ws
        .import_anki(collection_path.as_deref())
        .map_err(err_str)
}

#[tauri::command]
fn list_drafts(state: State<'_, AppState>) -> Result<Vec<DraftCard>, String> {
    state.ws.list_drafts().map_err(err_str)
}

#[tauri::command]
async fn preview_material_map(
    state: State<'_, AppState>,
    text: String,
    source: String,
) -> Result<anki_core::models::MaterialMapResult, String> {
    state
        .ws
        .preview_material_map(&text, &source)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn ingest_text(
    state: State<'_, AppState>,
    text: String,
    source: String,
    target_deck_id: String,
    profile: Option<String>,
    max_cards: Option<usize>,
    focus_nodes: Option<Vec<String>>,
    unfamiliar_basics: Option<Vec<String>>,
) -> Result<CurateLoopResult, String> {
    state
        .ws
        .ingest_text(
            &text,
            &source,
            &target_deck_id,
            profile.as_deref(),
            max_cards.unwrap_or(6),
            focus_nodes.as_deref(),
            unfamiliar_basics.as_deref(),
        )
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn ingest_pdf_path(
    state: State<'_, AppState>,
    path: String,
    target_deck_id: String,
    profile: Option<String>,
    max_cards: Option<usize>,
) -> Result<PdfIngestResult, String> {
    let (extracted_chars, result) = state
        .ws
        .ingest_pdf_file(
            Path::new(&path),
            &target_deck_id,
            profile.as_deref(),
            max_cards.unwrap_or(6),
        )
        .await
        .map_err(err_str)?;
    Ok(PdfIngestResult {
        extracted_chars,
        result,
    })
}

#[tauri::command]
fn import_lecture(state: State<'_, AppState>, path: String) -> Result<Lecture, String> {
    state.ws.import_lecture(Path::new(&path)).map_err(err_str)
}

#[tauri::command]
fn list_lectures(state: State<'_, AppState>) -> Result<Vec<Lecture>, String> {
    state.ws.list_lectures().map_err(err_str)
}

#[tauri::command]
fn read_lecture(
    state: State<'_, AppState>,
    file: String,
) -> Result<tauri::ipc::Response, String> {
    state
        .ws
        .read_lecture(&file)
        .map(tauri::ipc::Response::new)
        .map_err(err_str)
}

#[tauri::command]
fn read_page_text(
    state: State<'_, AppState>,
    file: String,
    page: u32,
) -> Result<Option<serde_json::Value>, String> {
    state.ws.read_page_text(&file, page).map_err(err_str)
}

#[tauri::command]
fn save_page_text(
    state: State<'_, AppState>,
    file: String,
    page: u32,
    text: serde_json::Value,
) -> Result<(), String> {
    state.ws.save_page_text(&file, page, &text).map_err(err_str)
}

#[cfg(target_os = "macos")]
#[tauri::command(async)]
fn recognize_picture(
    request: tauri::ipc::Request<'_>,
) -> Result<Option<Vec<vision::VisionLine>>, String> {
    let tauri::ipc::InvokeBody::Raw(image) = request.body() else {
        return Err("没有收到图片。".into());
    };
    let size = |name: &str| -> Option<f64> { request.headers().get(name)?.to_str().ok()?.parse().ok() };
    let (Some(width), Some(height)) = (size("width"), size("height")) else {
        return Err("没有收到图片大小。".into());
    };
    vision::recognize(image, width, height).map(Some)
}

#[cfg(not(target_os = "macos"))]
#[tauri::command]
fn recognize_picture() -> Option<()> {
    None
}

#[tauri::command]
async fn draft_lecture_question(
    state: State<'_, AppState>,
    quote: String,
    context: String,
) -> Result<QuestionDraft, String> {
    state
        .ws
        .draft_lecture_question(&quote, &context)
        .await
        .map_err(err_str)
}

#[tauri::command]
async fn plan_drill(
    state: State<'_, AppState>,
    file: String,
    page: u32,
    lines: Vec<String>,
    others: Vec<String>,
) -> Result<DrillPlan, String> {
    state.ws.plan_drill(&file, page, &lines, &others).await.map_err(err_str)
}

#[tauri::command]
async fn judge_drill(
    state: State<'_, AppState>,
    task: DrillTask,
    source: String,
    said: String,
) -> Result<DrillVerdict, String> {
    state.ws.judge_drill(&task, &source, &said).await.map_err(err_str)
}

#[tauri::command]
fn add_lecture_card(
    state: State<'_, AppState>,
    mark: LectureMark,
    draft: Option<QuestionDraft>,
) -> Result<CardWithState, String> {
    state.ws.add_lecture_card(mark, draft).map_err(err_str)
}

#[tauri::command]
fn add_lecture_picture(
    state: State<'_, AppState>,
    mark: LectureMark,
    image_file: String,
    image_size: [u32; 2],
    masks: Vec<OcclusionMask>,
) -> Result<Vec<CardWithState>, String> {
    state
        .ws
        .add_lecture_picture(mark, &image_file, image_size, masks)
        .map_err(err_str)
}

#[tauri::command]
fn split_card(
    state: State<'_, AppState>,
    card_id: String,
    children: Vec<SplitCardInput>,
) -> Result<SplitCardResult, String> {
    state.ws.split_card(&card_id, &children).map_err(err_str)
}

#[tauri::command]
fn store_image_bytes(
    state: State<'_, AppState>,
    bytes: Vec<u8>,
) -> Result<StoredMediaRef, String> {
    state.ws.store_image(&bytes).map_err(err_str)
}

#[tauri::command]
fn store_image_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<StoredMediaRef, String> {
    let bytes = fs::read(Path::new(&path)).map_err(err_str)?;
    state.ws.store_image(&bytes).map_err(err_str)
}

#[tauri::command]
fn store_media_bytes(
    state: State<'_, AppState>,
    bytes: Vec<u8>,
) -> Result<StoredMediaRef, String> {
    state
        .ws
        .store_media(&bytes)
        .map(|(_, media_ref)| media_ref)
        .map_err(err_str)
}

#[tauri::command]
fn store_media_path(
    state: State<'_, AppState>,
    path: String,
) -> Result<StoredMediaRef, String> {
    let bytes = fs::read(Path::new(&path)).map_err(err_str)?;
    state
        .ws
        .store_media(&bytes)
        .map(|(_, media_ref)| media_ref)
        .map_err(err_str)
}

#[tauri::command]
fn add_occlusion_cards(
    state: State<'_, AppState>,
    deck_id: String,
    deck_title: Option<String>,
    image_file: String,
    image_size: [u32; 2],
    prompt_prefix: String,
    source: Option<String>,
    masks: Vec<OcclusionMask>,
) -> Result<Vec<CardWithState>, String> {
    state
        .ws
        .add_occlusion_cards(
            &deck_id,
            deck_title.as_deref(),
            &image_file,
            image_size,
            &prompt_prefix,
            source.as_deref(),
            masks,
            Default::default(),
        )
        .map_err(err_str)
}

#[tauri::command]
fn accept_draft(
    state: State<'_, AppState>,
    draft_id: String,
    deck_id: Option<String>,
    question: Option<String>,
    answer: Option<String>,
    hint: Option<String>,
    raw_cloze: Option<String>,
) -> Result<CardWithState, String> {
    state
        .ws
        .accept_draft(
            &draft_id,
            deck_id.as_deref(),
            question.as_deref(),
            answer.as_deref(),
            hint.as_deref(),
            raw_cloze.as_deref(),
        )
        .map_err(err_str)
}

#[tauri::command]
fn discard_draft(state: State<'_, AppState>, draft_id: String) -> Result<(), String> {
    state.ws.discard_draft(&draft_id).map_err(err_str)
}

#[tauri::command]
async fn tutor_card(
    state: State<'_, AppState>,
    card_id: String,
    messages: Vec<TutorMessage>,
    mode: String,
    personal_anchor: Option<String>,
) -> Result<TutorResponse, String> {
    state
        .ws
        .tutor_card(&card_id, &messages, &mode, personal_anchor.as_deref())
        .await
        .map_err(err_str)
}

#[tauri::command]
fn get_settings(state: State<'_, AppState>) -> Result<PublicSettings, String> {
    state.ws.get_public_settings().map_err(err_str)
}

#[tauri::command]
async fn get_study_stats(
    state: State<'_, AppState>,
    refresh_anki_history: Option<bool>,
) -> Result<StudyStatsPayload, String> {
    let ws = state.ws.clone();
    let refresh = refresh_anki_history.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || ws.get_study_stats(refresh))
        .await
        .map_err(err_str)?
        .map_err(err_str)
}

#[tauri::command]
fn list_plugins(state: State<'_, AppState>) -> Result<Vec<PluginSummary>, String> {
    state.ws.list_plugins().map_err(err_str)
}

#[tauri::command]
fn set_plugin_enabled(
    state: State<'_, AppState>,
    plugin_id: String,
    enabled: bool,
) -> Result<Vec<PluginSummary>, String> {
    state
        .ws
        .set_plugin_enabled(&plugin_id, enabled)
        .map_err(err_str)
}

#[tauri::command]
fn anki_connect_status(state: State<'_, AppState>) -> AnkiConnectStatus {
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        state.bridge.status()
    }
    #[cfg(any(target_os = "android", target_os = "ios"))]
    {
        let _ = state;
        AnkiConnectStatus {
            enabled: false,
            running: false,
            bind_addr: None,
            last_error: Some("移动端不支持本机 AnkiConnect 监听".into()),
        }
    }
}

#[tauri::command]
async fn save_settings(
    state: State<'_, AppState>,
    patch: SettingsPatch,
) -> Result<PublicSettings, String> {
    let saved = state.ws.save_settings(&patch).map_err(err_str)?;
    #[cfg(not(any(target_os = "android", target_os = "ios")))]
    {
        if let Ok(internal) = state.ws.get_internal_settings() {
            let cfg = AnkiConnectConfig::from_settings(&internal);
            state.bridge.apply_config(state.ws.clone(), cfg).await;
        }
    }
    Ok(saved)
}

#[tauri::command]
async fn test_kimi(
    state: State<'_, AppState>,
    patch: Option<SettingsPatch>,
) -> Result<KimiTestResult, String> {
    state.ws.test_kimi(patch).await.map_err(err_str)
}

#[tauri::command]
async fn optimize_fsrs(
    state: State<'_, AppState>,
    collection_path: Option<String>,
) -> Result<FsrsOptimizationReport, String> {
    let ws = state.ws.clone();
    tauri::async_runtime::spawn_blocking(move || ws.optimize_fsrs(collection_path.as_deref()))
        .await
        .map_err(err_str)?
        .map_err(err_str)
}

#[tauri::command]
fn reset_fsrs_parameters(state: State<'_, AppState>) -> Result<PublicSettings, String> {
    state.ws.reset_fsrs_parameters().map_err(err_str)
}

#[tauri::command]
async fn sync_now(state: State<'_, AppState>) -> Result<SyncReport, String> {
    state.ws.sync_now().await.map_err(err_str)
}

#[tauri::command]
fn open_decks_folder(state: State<'_, AppState>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&state.ws.decks_dir)
            .spawn()
            .map_err(err_str)?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&state.ws.decks_dir)
            .spawn()
            .map_err(err_str)?;
    }
    Ok(())
}

#[tauri::command]
fn open_plugins_folder(state: State<'_, AppState>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("open")
            .arg(&state.ws.plugins_dir)
            .spawn()
            .map_err(err_str)?;
    }
    #[cfg(target_os = "windows")]
    {
        std::process::Command::new("explorer")
            .arg(&state.ws.plugins_dir)
            .spawn()
            .map_err(err_str)?;
    }
    Ok(())
}

fn parse_byte_range(header: &str, total: u64) -> Option<(u64, u64)> {
    if total == 0 {
        return None;
    }
    let spec = header.trim().strip_prefix("bytes=")?;
    // Only single range supported; ignore multi-range lists safely
    if spec.contains(',') {
        return None;
    }
    let (start_s, end_s) = spec.split_once('-')?;
    if start_s.is_empty() {
        let suffix: u64 = end_s.trim().parse().ok()?;
        if suffix == 0 {
            return None;
        }
        let start = total.saturating_sub(suffix);
        return Some((start, total - 1));
    }
    let start: u64 = start_s.trim().parse().ok()?;
    if start >= total {
        return None;
    }
    let end = if end_s.trim().is_empty() {
        total - 1
    } else {
        end_s.trim().parse::<u64>().ok()?.min(total - 1)
    };
    if end < start {
        return None;
    }
    Some((start, end))
}

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn serve_ankiconnect_blocking(root: PathBuf, port_override: Option<u16>, api_key_override: Option<String>) {
    let rt = tokio::runtime::Runtime::new().expect("tokio runtime");
    rt.block_on(async move {
        let ws = Arc::new(Workspace::open(&root).expect("failed to open workspace"));
        let mut internal = ws.get_internal_settings().expect("read settings");
        internal.anki_connect_enabled = true;
        if let Some(p) = port_override {
            internal.anki_connect_port = p;
        }
        if let Some(k) = api_key_override {
            internal.anki_connect_api_key = k;
        }
        let cfg = AnkiConnectConfig::from_settings(&internal);
        let mgr = AnkiConnectManager::new();
        let st = mgr.apply_config(ws, cfg).await;
        println!("{}", serde_json::to_string(&st).unwrap());
        let _ = tokio::signal::ctrl_c().await;
    });
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .register_uri_scheme_protocol("anki-media", |ctx, req| {
            let ws = ctx.app_handle().state::<AppState>().ws.clone();
            let raw_path = req.uri().path().trim_start_matches('/');
            let host = req.uri().host().unwrap_or("");
            // Support both canonical `anki-media://localhost/<file>` and legacy `anki-media://<file>`
            let candidate = if !raw_path.is_empty() {
                raw_path
            } else if host != "localhost" && !host.is_empty() {
                host
            } else {
                ""
            };
            if let Some(safe_path) = resolve_safe_media_path(&ws.media_dir, candidate) {
                if let Ok(mut file) = fs::File::open(&safe_path) {
                    if let Ok(meta) = file.metadata() {
                        let total = meta.len();
                        let mime = mime_from_ext(candidate);
                        let is_head = req.method() == tauri::http::Method::HEAD;
                        if let Some(range_val) =
                            req.headers().get("range").and_then(|v| v.to_str().ok())
                        {
                            if let Some((start, end)) = parse_byte_range(range_val, total) {
                                let len = (end - start + 1) as usize;
                                let mut buf = if is_head { Vec::new() } else { vec![0u8; len] };
                                if !is_head {
                                    if file.seek(SeekFrom::Start(start)).is_ok()
                                        && file.read_exact(&mut buf).is_ok()
                                    {
                                        // ok
                                    } else {
                                        return tauri::http::Response::builder()
                                            .status(500)
                                            .body(Vec::new())
                                            .unwrap();
                                    }
                                }
                                return tauri::http::Response::builder()
                                    .status(206)
                                    .header("Content-Type", mime)
                                    .header("Accept-Ranges", "bytes")
                                    .header("Content-Range", format!("bytes {}-{}/{}", start, end, total))
                                    .header("Content-Length", len.to_string())
                                    .header("X-Content-Type-Options", "nosniff")
                                    .header("Cache-Control", "private, max-age=31536000, immutable")
                                    .body(buf)
                                    .unwrap();
                            } else {
                                return tauri::http::Response::builder()
                                    .status(416)
                                    .header("Accept-Ranges", "bytes")
                                    .header("Content-Range", format!("bytes */{}", total))
                                    .header("X-Content-Type-Options", "nosniff")
                                    .body(Vec::new())
                                    .unwrap();
                            }
                        }

                        let bytes = if is_head {
                            Vec::new()
                        } else {
                            let mut b = Vec::with_capacity(total as usize);
                            if file.read_to_end(&mut b).is_err() {
                                return tauri::http::Response::builder()
                                    .status(500)
                                    .body(Vec::new())
                                    .unwrap();
                            }
                            b
                        };
                        return tauri::http::Response::builder()
                            .status(200)
                            .header("Content-Type", mime)
                            .header("Accept-Ranges", "bytes")
                            .header("Content-Length", total.to_string())
                            .header("X-Content-Type-Options", "nosniff")
                            .header("Cache-Control", "private, max-age=31536000, immutable")
                            .body(bytes)
                            .unwrap();
                    }
                }
            }
            tauri::http::Response::builder()
                .status(404)
                .header("X-Content-Type-Options", "nosniff")
                .body(Vec::new())
                .unwrap()
        })
        .setup(|app| {
            let root = resolve_workspace_root(app.handle());
            let ws = Arc::new(Workspace::open_with_examples(&root, false).expect("failed to open Agent Anki workspace"));
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            let bridge = Arc::new(AnkiConnectManager::new());

            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            {
                let ws_boot = ws.clone();
                let bridge_boot = bridge.clone();
                tauri::async_runtime::spawn(async move {
                    if let Ok(internal) = ws_boot.get_internal_settings() {
                        let cfg = AnkiConnectConfig::from_settings(&internal);
                        if cfg.enabled {
                            bridge_boot.apply_config(ws_boot, cfg).await;
                        }
                    }
                });
            }

            let app_home_url = app
                .get_webview_window("main")
                .and_then(|w| w.url().ok())
                .map(|u| u.to_string())
                .filter(|u| !u.is_empty() && u != "about:blank")
                .unwrap_or_else(|| {
                    if cfg!(debug_assertions) {
                        "http://localhost:1420/".to_string()
                    } else {
                        "tauri://localhost/".to_string()
                    }
                });

            app.manage(AppState {
                ws: ws.clone(),
                app_home_url,
                #[cfg(not(any(target_os = "android", target_os = "ios")))]
                bridge,
            });

            // Native desktop vibrancy (macOS Sidebar NSVisualEffectView / Windows Mica)
            #[cfg(target_os = "macos")]
            if std::env::var("AGENT_ANKI_BACKGROUND").is_ok() {
                let _ = app.set_activation_policy(tauri::ActivationPolicy::Accessory);
            }
            #[cfg(target_os = "macos")]
            if let Some(window) = app.get_webview_window("main") {
                use window_vibrancy::{apply_vibrancy, NSVisualEffectMaterial};
                let _ = apply_vibrancy(&window, NSVisualEffectMaterial::Sidebar, None, None);
            }
            #[cfg(target_os = "windows")]
            if let Some(window) = app.get_webview_window("main") {
                use window_vibrancy::apply_mica;
                let _ = apply_mica(&window, None);
            }

            // Global quick-capture shortcut on desktop (CmdOrCtrl + Shift + K)
            #[cfg(not(any(target_os = "android", target_os = "ios")))]
            if !IS_TRIAL {
                use tauri_plugin_global_shortcut::{GlobalShortcutExt, ShortcutState};
                let handle = app.handle().clone();
                let _ = app.handle().plugin(
                    tauri_plugin_global_shortcut::Builder::new()
                        .with_handler(move |_app, _shortcut, event| {
                            if event.state() == ShortcutState::Pressed {
                                if let Some(win) = handle.get_webview_window("main") {
                                    let _ = win.show();
                                    let _ = win.unminimize();
                                    let _ = win.set_focus();
                                    let _ = win.emit("quick-capture", ());
                                }
                            }
                        })
                        .build(),
                );
                let _ = app.global_shortcut().register("CommandOrControl+Shift+K");
            }

            // Background file watcher on local decks/ with trailing debounce so burst edits never drop
            let watch_dir = ws.decks_dir.clone();
            let ws_bg = ws.clone();
            let app_handle = app.handle().clone();
            std::thread::spawn(move || {
                let (tx, rx) = mpsc::channel::<()>();
                let mut watcher = match notify::recommended_watcher(move |res: notify::Result<notify::Event>| {
                    if let Ok(ev) = res {
                        let relevant = matches!(
                            ev.kind,
                            EventKind::Create(_) | EventKind::Modify(_) | EventKind::Remove(_)
                        ) && ev.paths.iter().any(|p| {
                            p.extension().and_then(|e| e.to_str()) == Some("md")
                        });
                        if relevant {
                            let _ = tx.send(());
                        }
                    }
                }) {
                    Ok(w) => w,
                    Err(_) => return,
                };
                if watcher.watch(&watch_dir, RecursiveMode::Recursive).is_err() {
                    return;
                }
                while rx.recv().is_ok() {
                    // Trailing debounce: wait until 450ms of quiet after last edit burst
                    while rx.recv_timeout(Duration::from_millis(450)).is_ok() {}
                    if ws_bg.sync_and_index(false).is_ok() {
                        let _ = app_handle.emit("decks-changed", ());
                    }
                }
            });

            Ok(())
        })
        .on_window_event(|window, event| {
            if window.label() != "main" {
                return;
            }
            if matches!(event, tauri::WindowEvent::Focused(true)) {
                let app = window.app_handle();
                if let Some(wv) = app.get_webview_window("main") {
                    let cur = wv.url().ok().map(|u| u.to_string()).unwrap_or_default();
                    if cur.is_empty() || cur == "about:blank" {
                        let home = app.state::<AppState>().app_home_url.clone();
                        if let Ok(target) = tauri::Url::parse(&home) {
                            let _ = wv.navigate(target);
                        }
                    } else {
                        let _ = wv.eval(BLANK_RECOVERY_JS);
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            apkg::anki_collection,
            apkg::save_anki_package,
            apkg::lecture_image,
            get_overview,
            get_cards,
            search_cards,
            review_card,
            undo_last_review,
            create_deck,
            add_card,
            add_covered_sentence,
            critique_covered_sentence,
            update_card,
            delete_card,
            restore_card,
            get_deck_raw,
            save_deck_raw,
            import_anki,
            list_drafts,
            preview_material_map,
            ingest_text,
            ingest_pdf_path,
            import_lecture,
            list_lectures,
            read_lecture,
            read_page_text,
            save_page_text,
            recognize_picture,
            draft_lecture_question,
            plan_drill,
            judge_drill,
            add_lecture_card,
            add_lecture_picture,
            accept_draft,
            discard_draft,
            tutor_card,
            split_card,
            store_image_bytes,
            store_image_path,
            store_media_bytes,
            store_media_path,
            add_occlusion_cards,
            get_study_stats,
            list_plugins,
            set_plugin_enabled,
            anki_connect_status,
            get_settings,
            save_settings,
            test_kimi,
            optimize_fsrs,
            reset_fsrs_parameters,
            sync_now,
            open_decks_folder,
            open_plugins_folder,
        ])
        .run(tauri::generate_context!())
        .expect("error while running Agent Anki");
}
