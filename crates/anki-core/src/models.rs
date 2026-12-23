use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Debug, Error)]
pub enum CoreError {
    #[error("{0}")]
    Validation(String),
    #[error("{0}")]
    Conflict(String),
    #[error("{0}")]
    NotFound(String),
    #[error("文件读写失败：{0}")]
    Io(#[from] std::io::Error),
    #[error("数据库错误：{0}")]
    Db(#[from] rusqlite::Error),
    #[error("序列化错误：{0}")]
    Json(#[from] serde_json::Error),
    #[error("网络请求失败：{0}")]
    Http(#[from] reqwest::Error),
    #[error("{0}")]
    External(String),
}

pub type CoreResult<T> = Result<T, CoreError>;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, Default)]
#[serde(rename_all = "lowercase")]
pub enum CardKind {
    #[default]
    Qa,
    Cloze,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum ReviewRating {
    Again,
    Hard,
    Good,
    Easy,
}

impl ReviewRating {
    pub fn as_str(&self) -> &'static str {
        match self {
            ReviewRating::Again => "again",
            ReviewRating::Hard => "hard",
            ReviewRating::Good => "good",
            ReviewRating::Easy => "easy",
        }
    }

    pub fn from_str_rating(s: &str) -> Option<Self> {
        match s.trim().to_ascii_lowercase().as_str() {
            "again" | "1" => Some(ReviewRating::Again),
            "hard" | "2" => Some(ReviewRating::Hard),
            "good" | "3" => Some(ReviewRating::Good),
            "easy" | "4" => Some(ReviewRating::Easy),
            _ => None,
        }
    }

    pub fn to_fsrs_u32(self) -> u32 {
        match self {
            ReviewRating::Again => 1,
            ReviewRating::Hard => 2,
            ReviewRating::Good => 3,
            ReviewRating::Easy => 4,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcclusionMask {
    pub id: String,
    /// Pixel rectangle `[x, y, width, height]` in immutable original image coordinates
    pub rect: [u32; 4],
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageOcclusionMeta {
    pub image: String,
    pub size: [u32; 2],
    pub target: String,
    #[serde(default = "default_io_mode")]
    pub mode: String,
    #[serde(default)]
    pub masks: Vec<OcclusionMask>,
}

fn default_io_mode() -> String {
    "hide-one".to_string()
}

fn default_meta_v() -> u32 {
    1
}

/// Versioned card metadata persisted as `<!-- anki: {...} -->` right between ID and Q/C.
/// Preserves unknown fields so future metadata survives edits cleanly.
#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CardMeta {
    #[serde(default = "default_meta_v")]
    pub v: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub profile: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub superseded_by: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub derived_from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub io: Option<ImageOcclusionMeta>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stamped_at: Option<String>,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub volatile: bool,
    #[serde(flatten)]
    pub extra: serde_json::Map<String, serde_json::Value>,
}

impl CardMeta {
    pub fn is_empty_meta(&self) -> bool {
        self.profile.is_none()
            && self.superseded_by.is_empty()
            && self.derived_from.is_none()
            && self.io.is_none()
            && self.stamped_at.is_none()
            && !self.volatile
            && self.extra.is_empty()
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckCard {
    pub id: String,
    pub deck_id: String,
    pub deck_name: String,
    pub file_path: String,
    pub line_start: usize,
    pub kind: CardKind,
    pub question: String,
    pub answer: String,
    pub raw_cloze: Option<String>,
    pub hint: Option<String>,
    pub source: Option<String>,
    pub depends: Vec<String>,
    pub anki_cid: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub meta: Option<CardMeta>,
}

impl DeckCard {
    pub fn is_retired(&self) -> bool {
        self.meta
            .as_ref()
            .map(|m| !m.superseded_by.is_empty())
            .unwrap_or(false)
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParseWarning {
    pub file_path: String,
    pub line: usize,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardScheduleState {
    pub card_id: String,
    pub due: String,
    pub stability: f64,
    #[serde(default)]
    pub stability_fast: f64,
    pub difficulty: f64,
    pub scheduled_days: f64,
    pub reps: i64,
    pub lapses: i64,
    /// 0=New, 1=Learning, 2=Review, 3=Relearning
    pub state: i64,
    pub last_review: Option<String>,
    pub anki_cid: Option<i64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MistakeNote {
    pub id: i64,
    pub card_id: String,
    pub note: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntervalPreview {
    pub again: String,
    pub hard: String,
    pub good: String,
    pub easy: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardWithState {
    #[serde(flatten)]
    pub card: DeckCard,
    pub fsrs: CardScheduleState,
    pub is_due: bool,
    pub is_leech: bool,
    pub locked_by: Vec<String>,
    pub mistake_notes: Vec<MistakeNote>,
    pub interval_preview: IntervalPreview,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckSummary {
    pub deck_id: String,
    pub deck_name: String,
    pub file_path: String,
    pub total: usize,
    pub due: usize,
    pub new_count: usize,
    pub leech_count: usize,
    pub locked_count: usize,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum LintSeverity {
    Error,
    Warning,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LintIssue {
    pub code: String,
    pub field: String,
    pub severity: LintSeverity,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DraftCard {
    pub id: String,
    pub deck_id: String,
    #[serde(default)]
    pub kind: CardKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub raw_cloze: Option<String>,
    pub question: String,
    pub answer: String,
    pub hint: String,
    pub source: String,
    pub duplicate_of_id: Option<String>,
    pub duplicate_reason: Option<String>,
    pub status: String,
    pub created_at: String,
    #[serde(default)]
    pub run_id: String,
    #[serde(default)]
    pub profile: String,
    #[serde(default)]
    pub rationale: String,
    #[serde(default)]
    pub lint_notes: Vec<LintIssue>,
    #[serde(default)]
    pub depends_on_drafts: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stamped_at: Option<String>,
    #[serde(default)]
    pub volatile: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialNode {
    pub id: String,
    pub title: String,
    /// "mechanism" | "fact" | "sequence"
    pub kind: String,
    pub summary: String,
    #[serde(default = "default_true")]
    pub recommended: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MaterialMapResult {
    pub big_picture: String,
    #[serde(default)]
    pub basics: Vec<String>,
    #[serde(default)]
    pub nodes: Vec<MaterialNode>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentStepTrace {
    pub round: u8,
    pub action: String,
    pub summary: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CurateLoopResult {
    pub run_id: String,
    pub profile: String,
    pub calls_used: u8,
    pub neighbors_checked: usize,
    pub repaired_count: usize,
    pub drafts: Vec<DraftCard>,
    pub trace: Vec<AgentStepTrace>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NeighborCard {
    pub card_id: String,
    pub deck_name: String,
    pub question: String,
    pub answer_excerpt: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredMediaRef {
    pub file_name: String,
    pub uri: String,
    pub sha256: String,
    pub mime: String,
    pub width: u32,
    pub height: u32,
    pub byte_len: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsrsConfig {
    #[serde(default)]
    pub parameters: Vec<f32>,
    #[serde(default = "default_desired_retention")]
    pub desired_retention: f32,
    #[serde(default = "default_enable_fuzz")]
    pub enable_fuzz: bool,
}

fn default_desired_retention() -> f32 {
    0.9
}

fn default_enable_fuzz() -> bool {
    true
}

impl Default for FsrsConfig {
    fn default() -> Self {
        Self {
            parameters: Vec::new(),
            desired_retention: 0.9,
            enable_fuzz: true,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsrsOptimizationReport {
    pub parameters: Vec<f32>,
    pub model_version: String,
    pub anki_reviews_used: usize,
    pub local_reviews_used: usize,
    pub training_items: usize,
    pub unique_cards: usize,
    pub default_log_loss: f32,
    pub optimized_log_loss: f32,
    pub default_rmse_bins: f32,
    pub optimized_rmse_bins: f32,
    #[serde(default)]
    pub holdout_default_log_loss: Option<f32>,
    #[serde(default)]
    pub holdout_optimized_log_loss: Option<f32>,
    pub trained_at: String,
    pub duration_ms: u64,
}

pub use anki_sync_proto::{
    CardSeedRecord, DeckAcceptedItem, DeckConflictItem, DeckMutationOp, DeckPushItem,
    ReviewEventRecord, ReviewUndoRecord, SyncChange, SyncPreferenceItem, SyncPullResponse,
    SyncPushRequest, SyncPushResponse,
};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub pushed_events: usize,
    pub pushed_undos: usize,
    pub pulled_changes: usize,
    pub pushed_decks: usize,
    pub pulled_decks: usize,
    pub conflict_files: Vec<String>,
    pub replayed_cards: usize,
    pub next_seq: i64,
    pub synced_at: String,
}

#[derive(Debug, Clone)]
pub struct AppSettingsInternal {
    pub kimi_api_key: String,
    pub kimi_base_url: String,
    pub kimi_model: String,
    pub pass_fail_mode: bool,
    pub serif_questions: bool,
    pub leech_threshold: i64,
    pub anki_collection_path: String,
    pub key_storage: String,
    pub desired_retention: f32,
    pub enable_fuzz: bool,
    pub fsrs_parameters: Vec<f32>,
    pub fsrs_report: Option<FsrsOptimizationReport>,
    pub sync_server_url: String,
    pub sync_token: String,
    pub last_sync_at: Option<String>,
    pub last_sync_seq: i64,
    pub device_id: String,
    pub anki_connect_enabled: bool,
    pub anki_connect_port: u16,
    pub anki_connect_api_key: String,
    pub anki_connect_origins: String,
}

impl AppSettingsInternal {
    pub fn fsrs_config(&self) -> FsrsConfig {
        FsrsConfig {
            parameters: self.fsrs_parameters.clone(),
            desired_retention: self.desired_retention.clamp(0.75, 0.97),
            enable_fuzz: self.enable_fuzz,
        }
    }
}

fn mask_secret(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.len() >= 10 {
        format!("{}...{}", &trimmed[..6], &trimmed[trimmed.len() - 4..])
    } else if !trimmed.is_empty() {
        "***已配置***".to_string()
    } else {
        String::new()
    }
}

/// Safe settings DTO sent to UI: NEVER contains plaintext kimi_api_key or sync_token
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PublicSettings {
    pub kimi_base_url: String,
    pub kimi_model: String,
    pub pass_fail_mode: bool,
    pub serif_questions: bool,
    pub leech_threshold: i64,
    pub anki_collection_path: String,
    pub kimi_api_key_masked: String,
    pub has_kimi_key: bool,
    pub key_storage: String,
    pub desired_retention: f32,
    pub enable_fuzz: bool,
    pub has_custom_fsrs: bool,
    pub fsrs_report: Option<FsrsOptimizationReport>,
    pub sync_server_url: String,
    pub sync_token_masked: String,
    pub has_sync_token: bool,
    pub last_sync_at: Option<String>,
    pub last_sync_seq: i64,
    pub device_id: String,
    pub anki_connect_enabled: bool,
    pub anki_connect_port: u16,
    pub has_anki_connect_key: bool,
    pub anki_connect_key_masked: String,
    pub anki_connect_origins: String,
}

impl From<&AppSettingsInternal> for PublicSettings {
    fn from(s: &AppSettingsInternal) -> Self {
        Self {
            kimi_base_url: s.kimi_base_url.clone(),
            kimi_model: s.kimi_model.clone(),
            pass_fail_mode: s.pass_fail_mode,
            serif_questions: s.serif_questions,
            leech_threshold: s.leech_threshold,
            anki_collection_path: s.anki_collection_path.clone(),
            kimi_api_key_masked: mask_secret(&s.kimi_api_key),
            has_kimi_key: !s.kimi_api_key.trim().is_empty(),
            key_storage: s.key_storage.clone(),
            desired_retention: s.desired_retention,
            enable_fuzz: s.enable_fuzz,
            has_custom_fsrs: !s.fsrs_parameters.is_empty(),
            fsrs_report: s.fsrs_report.clone(),
            sync_server_url: s.sync_server_url.clone(),
            sync_token_masked: mask_secret(&s.sync_token),
            has_sync_token: !s.sync_token.trim().is_empty(),
            last_sync_at: s.last_sync_at.clone(),
            last_sync_seq: s.last_sync_seq,
            device_id: s.device_id.clone(),
            anki_connect_enabled: s.anki_connect_enabled,
            anki_connect_port: s.anki_connect_port,
            has_anki_connect_key: !s.anki_connect_api_key.trim().is_empty(),
            anki_connect_key_masked: mask_secret(&s.anki_connect_api_key),
            anki_connect_origins: s.anki_connect_origins.clone(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SettingsPatch {
    pub kimi_api_key: Option<String>,
    pub kimi_base_url: Option<String>,
    pub kimi_model: Option<String>,
    pub pass_fail_mode: Option<bool>,
    pub serif_questions: Option<bool>,
    pub leech_threshold: Option<i64>,
    pub anki_collection_path: Option<String>,
    pub desired_retention: Option<f32>,
    pub enable_fuzz: Option<bool>,
    pub sync_server_url: Option<String>,
    pub sync_token: Option<String>,
    pub anki_connect_enabled: Option<bool>,
    pub anki_connect_port: Option<u16>,
    pub anki_connect_api_key: Option<String>,
    pub anki_connect_origins: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TutorMessage {
    pub role: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitCardInput {
    pub question: String,
    pub answer: String,
    #[serde(default)]
    pub hint: Option<String>,
    #[serde(default)]
    pub rationale: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SplitCardResult {
    pub retired_card_id: String,
    pub created_cards: Vec<CardWithState>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct CardRewriteSuggestion {
    #[serde(default)]
    pub target_card_id: String,
    #[serde(default)]
    pub diagnosis: Option<String>,
    pub question: Option<String>,
    pub answer: Option<String>,
    pub hint: Option<String>,
    pub mistake_summary: Option<String>,
    #[serde(default)]
    pub split_cards: Vec<SplitCardInput>,
    #[serde(default)]
    pub lint_notes: Vec<LintIssue>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TutorResponse {
    #[serde(default)]
    pub target_card_id: String,
    pub reply: String,
    pub suggestion: Option<CardRewriteSuggestion>,
    pub mistake_logged: Option<String>,
    #[serde(default)]
    pub calls_used: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnkiImportResult {
    pub imported: usize,
    pub skipped_duplicates: usize,
    pub decks_created: Vec<String>,
    pub media_copied: usize,
    pub fsrs_preserved: usize,
    pub source_path: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceOverview {
    pub decks: Vec<DeckSummary>,
    pub total_cards: usize,
    pub total_due: usize,
    pub total_leeches: usize,
    pub pending_drafts: usize,
    pub reviewed_today: i64,
    pub retention_rate: Option<f64>,
    pub warnings: Vec<ParseWarning>,
    pub decks_dir: String,
    pub has_kimi_key: bool,
    pub detected_anki_path: Option<String>,
    pub pending_sync_events: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RawDeckPayload {
    pub file_path: String,
    pub content: String,
    pub content_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveRawResult {
    pub cards_count: usize,
    pub content_hash: String,
    pub warnings: Vec<ParseWarning>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoResult {
    pub card_id: String,
    pub card: Option<CardWithState>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KimiTestResult {
    pub ok: bool,
    pub models: Vec<String>,
    pub message: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub card_id: String,
    pub deck_id: String,
    pub deck_name: String,
    pub question: String,
    pub answer_snippet: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnkiRevlogHistoryRow {
    pub source_id: String,
    pub revlog_id_ms: i64,
    pub anki_cid: i64,
    pub usn: i64,
    pub ease: i64,
    pub ivl: i64,
    pub last_ivl: i64,
    pub factor: i64,
    pub time_ms: i64,
    pub kind: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeatmapDay {
    pub date: String,
    pub count: usize,
    pub time_ms: i64,
    pub level: u8,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FutureDueBucket {
    pub day_offset: i32,
    pub date: String,
    pub count: usize,
    pub cumulative: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FutureDueStats {
    pub backlog_count: usize,
    pub due_now_count: usize,
    pub new_count: usize,
    pub learning_count: usize,
    pub locked_count: usize,
    pub buckets: Vec<FutureDueBucket>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RetentionWindow {
    pub young_pass: usize,
    pub young_total: usize,
    pub young_rate: Option<f64>,
    pub mature_pass: usize,
    pub mature_total: usize,
    pub mature_rate: Option<f64>,
    pub total_pass: usize,
    pub total_count: usize,
    pub total_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrueRetentionStats {
    pub last_7d: RetentionWindow,
    pub last_30d: RetentionWindow,
    pub all_time: RetentionWindow,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HourlyBucket {
    pub hour: u32,
    pub count: usize,
    pub pass_rate: Option<f64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HistogramBin {
    pub label: String,
    pub count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardMaturityStats {
    pub total_active: usize,
    pub new_count: usize,
    pub learning_count: usize,
    pub young_count: usize,
    pub mature_count: usize,
    pub avg_interval_days: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AnswerButtonStats {
    pub again: usize,
    pub hard: usize,
    pub good: usize,
    pub easy: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FsrsDistributionStats {
    pub desired_retention: f32,
    pub tracked_cards: usize,
    pub avg_stability_s90: Option<f64>,
    pub avg_difficulty: Option<f64>,
    pub avg_retrievability: Option<f64>,
    pub stability_bins: Vec<HistogramBin>,
    pub difficulty_bins: Vec<HistogramBin>,
    pub retrievability_bins: Vec<HistogramBin>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StudyStatsPayload {
    pub as_of: String,
    pub rollover_hour: u32,
    pub today_reviews: usize,
    pub today_time_ms: i64,
    pub total_reviews: usize,
    pub total_study_hours: f64,
    pub active_days: usize,
    pub current_streak: usize,
    pub longest_streak: usize,
    pub avg_reviews_per_active_day: f64,
    pub anki_history_count: usize,
    pub local_events_count: usize,
    pub heatmap: Vec<HeatmapDay>,
    pub future_due: FutureDueStats,
    pub card_maturity: CardMaturityStats,
    pub true_retention: TrueRetentionStats,
    pub answer_buttons: AnswerButtonStats,
    pub hourly: Vec<HourlyBucket>,
    pub fsrs_dist: FsrsDistributionStats,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginProfileSummary {
    pub id: String,
    pub label: String,
    pub base: String,
    pub deck_prefixes: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginSummary {
    pub id: String,
    pub name: String,
    pub description: String,
    pub sha256: String,
    pub enabled: bool,
    pub needs_reapproval: bool,
    pub profiles: Vec<PluginProfileSummary>,
}
