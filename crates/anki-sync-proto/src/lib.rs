use serde::{Deserialize, Serialize};

pub const MAX_PUSH_BODY_BYTES: usize = 8 * 1024 * 1024;
pub const MAX_DECK_CONTENT_BYTES: usize = 1024 * 1024;
pub const MAX_EVENTS_PER_PUSH: usize = 1_000;
pub const MAX_DECKS_PER_PUSH: usize = 100;
pub const DEFAULT_PULL_LIMIT: i64 = 500;
pub const MAX_PULL_LIMIT: i64 = 1_000;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CardSeedRecord {
    pub card_id: String,
    pub state_json: String,
    pub schema_version: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewEventRecord {
    pub event_id: String,
    pub device_id: String,
    pub card_id: String,
    pub rating: String,
    pub reviewed_at: String,
    pub reviewed_at_us: i64,
    pub prev_state_json: String,
    pub next_state_json: String,
    pub duration_ms: i64,
    #[serde(default)]
    pub synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewUndoRecord {
    pub undo_id: String,
    pub target_event_id: String,
    pub device_id: String,
    pub created_at: String,
    #[serde(default)]
    pub synced_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "lowercase")]
pub enum DeckMutationOp {
    Upsert {
        content: String,
        content_sha256: String,
    },
    Delete,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckPushItem {
    pub deck_id: String,
    pub base_seq: Option<i64>,
    pub base_sha256: Option<String>,
    #[serde(flatten)]
    pub op: DeckMutationOp,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckAcceptedItem {
    pub deck_id: String,
    pub new_seq: i64,
    pub content_sha256: Option<String>,
    pub deleted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DeckConflictItem {
    pub deck_id: String,
    pub remote_seq: i64,
    pub remote_sha256: Option<String>,
    pub remote_content: Option<String>,
    pub remote_deleted: bool,
    pub remote_updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPreferenceItem {
    pub key: String,
    /// JSON value (JSON `null` explicitly resets FSRS parameters back to defaults)
    pub value: serde_json::Value,
    pub edit_clock: i64,
    pub device_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushRequest {
    pub request_id: String,
    pub seeds: Vec<CardSeedRecord>,
    pub review_events: Vec<ReviewEventRecord>,
    pub review_undos: Vec<ReviewUndoRecord>,
    pub decks: Vec<DeckPushItem>,
    pub preferences: Vec<SyncPreferenceItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPushResponse {
    pub account_id: String,
    pub sync_epoch: String,
    pub accepted_seeds: usize,
    pub acknowledged_event_ids: Vec<String>,
    pub duplicate_events: usize,
    pub acknowledged_undo_ids: Vec<String>,
    pub accepted_decks: Vec<DeckAcceptedItem>,
    pub conflicts: Vec<DeckConflictItem>,
    pub acknowledged_pref_clocks: Vec<(String, i64)>,
    pub head_seq: i64,
    pub server_time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncChange {
    pub seq: i64,
    /// One of: "card_seed" | "review" | "review_undo" | "deck" | "preference"
    pub kind: String,
    pub entity_id: String,
    pub payload: serde_json::Value,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPullResponse {
    pub account_id: String,
    pub sync_epoch: String,
    pub changes: Vec<SyncChange>,
    pub snapshot_seq: i64,
    pub next_seq: i64,
    pub has_more: bool,
    pub server_time: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApiErrorBody {
    pub code: String,
    pub message: String,
    pub retryable: bool,
}
