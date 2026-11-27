use std::sync::Arc;

use anki_sync_proto::{
    ApiErrorBody, DeckAcceptedItem, DeckConflictItem, DeckMutationOp, SyncChange,
    SyncPullResponse, SyncPushRequest, SyncPushResponse, DEFAULT_PULL_LIMIT,
    MAX_DECKS_PER_PUSH, MAX_DECK_CONTENT_BYTES, MAX_EVENTS_PER_PUSH, MAX_PULL_LIMIT,
};
use axum::body::Bytes;
use axum::extract::{Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{DateTime, Utc};
use serde::Deserialize;
use sqlx::{PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use crate::auth::{authenticate, hex_encode, sha256_bytes};

#[derive(Clone)]
pub struct ServerState {
    pub pool: PgPool,
}

pub struct ApiError {
    pub status: StatusCode,
    pub code: &'static str,
    pub message: String,
    pub retryable: bool,
}

impl ApiError {
    fn new(status: StatusCode, code: &'static str, msg: impl Into<String>, retryable: bool) -> Self {
        Self {
            status,
            code,
            message: msg.into(),
            retryable,
        }
    }

    fn unauthorized() -> Self {
        Self::new(StatusCode::UNAUTHORIZED, "UNAUTHORIZED", "无效或已吊销的同步令牌", false)
    }

    fn bad_request(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::BAD_REQUEST, "BAD_REQUEST", msg, false)
    }

    fn conflict(msg: impl Into<String>) -> Self {
        Self::new(StatusCode::CONFLICT, "CONFLICT", msg, false)
    }

    fn db(err: sqlx::Error) -> Self {
        tracing::error!(error = %err, "database operation failed");
        Self::new(
            StatusCode::SERVICE_UNAVAILABLE,
            "DB_ERROR",
            "同步数据库暂时不可用，请稍后重试",
            true,
        )
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(ApiErrorBody {
                code: self.code.to_string(),
                message: self.message,
                retryable: self.retryable,
            }),
        )
            .into_response()
    }
}

fn validate_safe_deck_id(deck_id: &str) -> Result<(), ApiError> {
    let trimmed = deck_id.trim();
    if trimmed.is_empty()
        || trimmed.len() > 240
        || trimmed.starts_with('/')
        || trimmed.starts_with('\\')
        || trimmed.contains('\0')
        || trimmed.contains(".conflict-")
    {
        return Err(ApiError::bad_request(format!("非法 deck_id: {}", deck_id)));
    }
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." || seg.contains('\\') {
            return Err(ApiError::bad_request(format!("非法 deck_id 路径段: {}", deck_id)));
        }
    }
    Ok(())
}

async fn alloc_seq(tx: &mut Transaction<'_, Postgres>, account_id: Uuid) -> Result<i64, ApiError> {
    let row = sqlx::query(
        "UPDATE sync_accounts SET head_seq = head_seq + 1 WHERE account_id = $1 RETURNING head_seq",
    )
    .bind(account_id)
    .fetch_one(&mut **tx)
    .await
    .map_err(ApiError::db)?;
    row.try_get("head_seq").map_err(ApiError::db)
}

async fn append_change(
    tx: &mut Transaction<'_, Postgres>,
    account_id: Uuid,
    seq: i64,
    kind: &str,
    entity_id: &str,
    payload: &serde_json::Value,
) -> Result<(), ApiError> {
    sqlx::query(
        "INSERT INTO sync_changes (account_id, seq, kind, entity_id, payload)
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(account_id)
    .bind(seq)
    .bind(kind)
    .bind(entity_id)
    .bind(payload)
    .execute(&mut **tx)
    .await
    .map_err(ApiError::db)?;
    Ok(())
}

pub async fn health_handler(State(state): State<Arc<ServerState>>) -> Result<Json<serde_json::Value>, ApiError> {
    let one: i32 = sqlx::query_scalar("SELECT 1")
        .fetch_one(&state.pool)
        .await
        .map_err(ApiError::db)?;
    Ok(Json(serde_json::json!({
        "ok": one == 1,
        "service": "anki-sync-server",
        "time": Utc::now().to_rfc3339(),
    })))
}

pub async fn push_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Json(req): Json<SyncPushRequest>,
) -> Result<Json<SyncPushResponse>, ApiError> {
    let auth = authenticate(&state.pool, &headers)
        .await
        .map_err(|_| ApiError::unauthorized())?;

    // Validate request bounds before acquiring DB transaction lock
    let request_id = Uuid::parse_str(&req.request_id)
        .map_err(|_| ApiError::bad_request("requestId 必须是合法 UUID"))?;
    if req.review_events.len() > MAX_EVENTS_PER_PUSH {
        return Err(ApiError::bad_request("单批 reviewEvents 超过上限"));
    }
    if req.review_undos.len() > MAX_EVENTS_PER_PUSH {
        return Err(ApiError::bad_request("单批 reviewUndos 超过上限"));
    }
    if req.decks.len() > MAX_DECKS_PER_PUSH {
        return Err(ApiError::bad_request("单批 decks 超过上限"));
    }
    for d in &req.decks {
        validate_safe_deck_id(&d.deck_id)?;
        if let DeckMutationOp::Upsert { ref content, .. } = d.op {
            if content.len() > MAX_DECK_CONTENT_BYTES {
                return Err(ApiError::bad_request(format!(
                    "卡组 {} 超过 1 MiB 大小限制",
                    d.deck_id
                )));
            }
        }
    }

    let payload_bytes = serde_json::to_vec(&req).map_err(|e| ApiError::bad_request(e.to_string()))?;
    let payload_hash = sha256_bytes(&payload_bytes);

    let mut tx = state.pool.begin().await.map_err(ApiError::db)?;

    // Acquire per-account exclusive row lock so allocated seq order strictly matches commit order
    let acc_row = sqlx::query(
        "SELECT head_seq, sync_epoch FROM sync_accounts WHERE account_id = $1 FOR UPDATE",
    )
    .bind(auth.account_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::db)?;
    let mut head_seq: i64 = acc_row.try_get("head_seq").map_err(ApiError::db)?;
    let sync_epoch: Uuid = acc_row.try_get("sync_epoch").map_err(ApiError::db)?;

    // Check idempotency receipt cache
    if let Some(receipt) = sqlx::query(
        "SELECT payload_hash, response_json FROM sync_push_receipts WHERE account_id = $1 AND request_id = $2",
    )
    .bind(auth.account_id)
    .bind(request_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(ApiError::db)?
    {
        let stored_hash: Vec<u8> = receipt.try_get("payload_hash").map_err(ApiError::db)?;
        if stored_hash.as_slice() != payload_hash.as_slice() {
            return Err(ApiError::conflict("相同的 requestId 提交了不同内容"));
        }
        let cached: serde_json::Value = receipt.try_get("response_json").map_err(ApiError::db)?;
        let parsed: SyncPushResponse =
            serde_json::from_value(cached).map_err(|e| ApiError::bad_request(e.to_string()))?;
        tx.commit().await.map_err(ApiError::db)?;
        return Ok(Json(parsed));
    }

    let mut accepted_seeds = 0usize;
    let mut acked_event_ids: Vec<String> = Vec::new();
    let mut duplicate_events = 0usize;
    let mut acked_undo_ids: Vec<String> = Vec::new();
    let mut accepted_decks: Vec<DeckAcceptedItem> = Vec::new();
    let mut conflicts: Vec<DeckConflictItem> = Vec::new();
    let mut acked_pref_clocks: Vec<(String, i64)> = Vec::new();

    // 1. Immutable card seeds
    for seed in &req.seeds {
        if seed.card_id.trim().is_empty() {
            return Err(ApiError::bad_request("card_seed 缺少 cardId"));
        }
        let exists: Option<i64> = sqlx::query_scalar(
            "SELECT seq FROM card_seeds WHERE account_id = $1 AND card_id = $2",
        )
        .bind(auth.account_id)
        .bind(&seed.card_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::db)?;

        if exists.is_some() {
            continue;
        }
        let state_val: serde_json::Value = serde_json::from_str(&seed.state_json)
            .map_err(|_| ApiError::bad_request("card_seed.stateJson 不是有效 JSON"))?;
        let seq = alloc_seq(&mut tx, auth.account_id).await?;
        head_seq = seq;
        let payload = serde_json::to_value(seed).map_err(|e| ApiError::bad_request(e.to_string()))?;
        append_change(&mut tx, auth.account_id, seq, "card_seed", &seed.card_id, &payload).await?;
        sqlx::query(
            "INSERT INTO card_seeds (account_id, card_id, state_json, schema_version, seq)
             VALUES ($1, $2, $3, $4, $5)",
        )
        .bind(auth.account_id)
        .bind(&seed.card_id)
        .bind(&state_val)
        .bind(seed.schema_version.max(1))
        .bind(seq)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::db)?;
        accepted_seeds += 1;
    }

    // 2. Append-only review events (idempotent on identical event_id, reject tampered duplicate)
    for ev in &req.review_events {
        let ev_uuid = Uuid::parse_str(&ev.event_id)
            .map_err(|_| ApiError::bad_request(format!("非法 eventId: {}", ev.event_id)))?;
        if !matches!(ev.rating.as_str(), "again" | "hard" | "good" | "easy") {
            return Err(ApiError::bad_request(format!("非法 rating: {}", ev.rating)));
        }
        let reviewed_at: DateTime<Utc> = DateTime::parse_from_rfc3339(&ev.reviewed_at)
            .map(|d| d.with_timezone(&Utc))
            .map_err(|_| ApiError::bad_request("非法 reviewedAt 时间格式"))?;
        let reviewed_at_us = if ev.reviewed_at_us > 0 {
            ev.reviewed_at_us
        } else {
            reviewed_at.timestamp_micros()
        };

        if let Some(existing) = sqlx::query(
            "SELECT card_id, rating, reviewed_at_us FROM review_events WHERE account_id = $1 AND event_id = $2",
        )
        .bind(auth.account_id)
        .bind(ev_uuid)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::db)?
        {
            let ex_card: String = existing.try_get("card_id").map_err(ApiError::db)?;
            let ex_rating: String = existing.try_get("rating").map_err(ApiError::db)?;
            let ex_us: i64 = existing.try_get("reviewed_at_us").map_err(ApiError::db)?;
            if ex_card != ev.card_id || ex_rating != ev.rating || ex_us != reviewed_at_us {
                return Err(ApiError::conflict(format!(
                    "事件 {} 已存在但不可变字段不一致",
                    ev.event_id
                )));
            }
            duplicate_events += 1;
            acked_event_ids.push(ev.event_id.clone());
            continue;
        }

        let prev_val: serde_json::Value = serde_json::from_str(&ev.prev_state_json)
            .map_err(|_| ApiError::bad_request("prevStateJson 非法"))?;
        let next_val: serde_json::Value = serde_json::from_str(&ev.next_state_json)
            .map_err(|_| ApiError::bad_request("nextStateJson 非法"))?;

        let mut canonical_ev = ev.clone();
        canonical_ev.reviewed_at_us = reviewed_at_us;
        canonical_ev.synced_at = None;

        let seq = alloc_seq(&mut tx, auth.account_id).await?;
        head_seq = seq;
        let payload = serde_json::to_value(&canonical_ev)
            .map_err(|e| ApiError::bad_request(e.to_string()))?;
        append_change(&mut tx, auth.account_id, seq, "review", &ev.event_id, &payload).await?;

        sqlx::query(
            "INSERT INTO review_events
             (account_id, event_id, device_id, card_id, rating, reviewed_at, reviewed_at_us, duration_ms, prev_state, next_state, seq)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)",
        )
        .bind(auth.account_id)
        .bind(ev_uuid)
        .bind(&ev.device_id)
        .bind(&ev.card_id)
        .bind(&ev.rating)
        .bind(reviewed_at)
        .bind(reviewed_at_us)
        .bind(ev.duration_ms.max(0))
        .bind(&prev_val)
        .bind(&next_val)
        .bind(seq)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::db)?;

        acked_event_ids.push(ev.event_id.clone());
    }

    // 3. Immutable review_undos (strict dependency check: target_event_id must exist)
    for u in &req.review_undos {
        let undo_uuid = Uuid::parse_str(&u.undo_id)
            .map_err(|_| ApiError::bad_request("非法 undoId"))?;
        let target_uuid = Uuid::parse_str(&u.target_event_id)
            .map_err(|_| ApiError::bad_request("非法 targetEventId"))?;
        let created_at: DateTime<Utc> = DateTime::parse_from_rfc3339(&u.created_at)
            .map(|d| d.with_timezone(&Utc))
            .map_err(|_| ApiError::bad_request("非法 undo createdAt"))?;

        let existing_undo: Option<Uuid> = sqlx::query_scalar(
            "SELECT undo_id FROM review_undos WHERE account_id = $1 AND (undo_id = $2 OR target_event_id = $3)",
        )
        .bind(auth.account_id)
        .bind(undo_uuid)
        .bind(target_uuid)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::db)?;
        if existing_undo.is_some() {
            acked_undo_ids.push(u.undo_id.clone());
            continue;
        }

        let target_exists: Option<i64> = sqlx::query_scalar(
            "SELECT seq FROM review_events WHERE account_id = $1 AND event_id = $2",
        )
        .bind(auth.account_id)
        .bind(target_uuid)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::db)?;
        if target_exists.is_none() {
            // Do not acknowledge undo until target review_event exists on server
            continue;
        }

        let seq = alloc_seq(&mut tx, auth.account_id).await?;
        head_seq = seq;
        let payload = serde_json::to_value(u).map_err(|e| ApiError::bad_request(e.to_string()))?;
        append_change(&mut tx, auth.account_id, seq, "review_undo", &u.undo_id, &payload).await?;
        sqlx::query(
            "INSERT INTO review_undos (account_id, undo_id, target_event_id, device_id, created_at, seq)
             VALUES ($1, $2, $3, $4, $5, $6)",
        )
        .bind(auth.account_id)
        .bind(undo_uuid)
        .bind(target_uuid)
        .bind(&u.device_id)
        .bind(created_at)
        .bind(seq)
        .execute(&mut *tx)
        .await
        .map_err(ApiError::db)?;
        acked_undo_ids.push(u.undo_id.clone());
    }

    // 4. Deck mutations with CAS + deletion tombstones (server always recomputes UTF-8 SHA-256)
    for d in &req.decks {
        let existing = sqlx::query(
            "SELECT content, content_sha256, deleted_at, updated_at, seq
             FROM decks WHERE account_id = $1 AND deck_id = $2",
        )
        .bind(auth.account_id)
        .bind(&d.deck_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::db)?;

        match &d.op {
            DeckMutationOp::Upsert { content, .. } => {
                let server_hash_bytes = sha256_bytes(content.as_bytes());
                let server_hash_hex = hex_encode(&server_hash_bytes);

                if let Some(ex) = existing {
                    let ex_seq: i64 = ex.try_get("seq").map_err(ApiError::db)?;
                    let ex_content: Option<String> = ex.try_get("content").map_err(ApiError::db)?;
                    let ex_hash: Option<Vec<u8>> = ex.try_get("content_sha256").map_err(ApiError::db)?;
                    let ex_hash_hex = ex_hash.as_deref().map(hex_encode);
                    let ex_deleted: bool = ex
                        .try_get::<Option<DateTime<Utc>>, _>("deleted_at")
                        .map_err(ApiError::db)?
                        .is_some();
                    let ex_updated: DateTime<Utc> = ex.try_get("updated_at").map_err(ApiError::db)?;

                    // Already identical content -> idempotent no-op
                    if !ex_deleted && ex_hash_hex.as_deref() == Some(server_hash_hex.as_str()) {
                        accepted_decks.push(DeckAcceptedItem {
                            deck_id: d.deck_id.clone(),
                            new_seq: ex_seq,
                            content_sha256: Some(server_hash_hex),
                            deleted: false,
                        });
                        continue;
                    }

                    // CAS check: client's base_seq or base_sha256 must match server head
                    let seq_matches = d.base_seq == Some(ex_seq);
                    let hash_matches = !ex_deleted
                        && d.base_sha256.is_some()
                        && d.base_sha256 == ex_hash_hex;
                    if !seq_matches && !hash_matches {
                        conflicts.push(DeckConflictItem {
                            deck_id: d.deck_id.clone(),
                            remote_seq: ex_seq,
                            remote_sha256: ex_hash_hex,
                            remote_content: ex_content,
                            remote_deleted: ex_deleted,
                            remote_updated_at: ex_updated.to_rfc3339(),
                        });
                        continue;
                    }

                    let seq = alloc_seq(&mut tx, auth.account_id).await?;
                    head_seq = seq;
                    let now_rfc = Utc::now().to_rfc3339();
                    let payload = serde_json::json!({
                        "deckId": d.deck_id,
                        "deleted": false,
                        "content": content,
                        "contentSha256": server_hash_hex,
                        "updatedByDevice": auth.device_id,
                        "updatedAt": now_rfc,
                    });
                    append_change(&mut tx, auth.account_id, seq, "deck", &d.deck_id, &payload).await?;
                    sqlx::query(
                        "UPDATE decks
                         SET content = $1, content_sha256 = $2, deleted_at = NULL, updated_at = clock_timestamp(), updated_by_device = $3, seq = $4
                         WHERE account_id = $5 AND deck_id = $6",
                    )
                    .bind(content)
                    .bind(server_hash_bytes.as_slice())
                    .bind(&auth.device_id)
                    .bind(seq)
                    .bind(auth.account_id)
                    .bind(&d.deck_id)
                    .execute(&mut *tx)
                    .await
                    .map_err(ApiError::db)?;

                    accepted_decks.push(DeckAcceptedItem {
                        deck_id: d.deck_id.clone(),
                        new_seq: seq,
                        content_sha256: Some(server_hash_hex),
                        deleted: false,
                    });
                } else {
                    let seq = alloc_seq(&mut tx, auth.account_id).await?;
                    head_seq = seq;
                    let now_rfc = Utc::now().to_rfc3339();
                    let payload = serde_json::json!({
                        "deckId": d.deck_id,
                        "deleted": false,
                        "content": content,
                        "contentSha256": server_hash_hex,
                        "updatedByDevice": auth.device_id,
                        "updatedAt": now_rfc,
                    });
                    append_change(&mut tx, auth.account_id, seq, "deck", &d.deck_id, &payload).await?;
                    sqlx::query(
                        "INSERT INTO decks (account_id, deck_id, content, content_sha256, deleted_at, updated_at, updated_by_device, seq)
                         VALUES ($1, $2, $3, $4, NULL, clock_timestamp(), $5, $6)",
                    )
                    .bind(auth.account_id)
                    .bind(&d.deck_id)
                    .bind(content)
                    .bind(server_hash_bytes.as_slice())
                    .bind(&auth.device_id)
                    .bind(seq)
                    .execute(&mut *tx)
                    .await
                    .map_err(ApiError::db)?;

                    accepted_decks.push(DeckAcceptedItem {
                        deck_id: d.deck_id.clone(),
                        new_seq: seq,
                        content_sha256: Some(server_hash_hex),
                        deleted: false,
                    });
                }
            }
            DeckMutationOp::Delete => {
                let Some(ex) = existing else {
                    continue;
                };
                let ex_seq: i64 = ex.try_get("seq").map_err(ApiError::db)?;
                let ex_content: Option<String> = ex.try_get("content").map_err(ApiError::db)?;
                let ex_hash: Option<Vec<u8>> = ex.try_get("content_sha256").map_err(ApiError::db)?;
                let ex_hash_hex = ex_hash.as_deref().map(hex_encode);
                let ex_deleted: bool = ex
                    .try_get::<Option<DateTime<Utc>>, _>("deleted_at")
                    .map_err(ApiError::db)?
                    .is_some();
                let ex_updated: DateTime<Utc> = ex.try_get("updated_at").map_err(ApiError::db)?;

                if ex_deleted {
                    accepted_decks.push(DeckAcceptedItem {
                        deck_id: d.deck_id.clone(),
                        new_seq: ex_seq,
                        content_sha256: None,
                        deleted: true,
                    });
                    continue;
                }

                let seq_matches = d.base_seq == Some(ex_seq);
                let hash_matches = d.base_sha256.is_some() && d.base_sha256 == ex_hash_hex;
                if !seq_matches && !hash_matches {
                    conflicts.push(DeckConflictItem {
                        deck_id: d.deck_id.clone(),
                        remote_seq: ex_seq,
                        remote_sha256: ex_hash_hex,
                        remote_content: ex_content,
                        remote_deleted: false,
                        remote_updated_at: ex_updated.to_rfc3339(),
                    });
                    continue;
                }

                let seq = alloc_seq(&mut tx, auth.account_id).await?;
                head_seq = seq;
                let now_rfc = Utc::now().to_rfc3339();
                let payload = serde_json::json!({
                    "deckId": d.deck_id,
                    "deleted": true,
                    "content": null,
                    "contentSha256": null,
                    "updatedByDevice": auth.device_id,
                    "updatedAt": now_rfc,
                });
                append_change(&mut tx, auth.account_id, seq, "deck", &d.deck_id, &payload).await?;
                sqlx::query(
                    "UPDATE decks
                     SET content = NULL, content_sha256 = NULL, deleted_at = clock_timestamp(), updated_at = clock_timestamp(), updated_by_device = $1, seq = $2
                     WHERE account_id = $3 AND deck_id = $4",
                )
                .bind(&auth.device_id)
                .bind(seq)
                .bind(auth.account_id)
                .bind(&d.deck_id)
                .execute(&mut *tx)
                .await
                .map_err(ApiError::db)?;

                accepted_decks.push(DeckAcceptedItem {
                    deck_id: d.deck_id.clone(),
                    new_seq: seq,
                    content_sha256: None,
                    deleted: true,
                });
            }
        }
    }

    // 5. Preferences with logical clock (edit_clock, device_id) LWW
    for pref in &req.preferences {
        if pref.key != "fsrsConfig" || pref.edit_clock <= 0 {
            continue;
        }
        let existing = sqlx::query(
            "SELECT edit_clock, device_id FROM preferences WHERE account_id = $1 AND key = $2",
        )
        .bind(auth.account_id)
        .bind(&pref.key)
        .fetch_optional(&mut *tx)
        .await
        .map_err(ApiError::db)?;

        let should_apply = match existing {
            None => true,
            Some(row) => {
                let cur_clock: i64 = row.try_get("edit_clock").map_err(ApiError::db)?;
                let cur_dev: String = row.try_get("device_id").map_err(ApiError::db)?;
                (pref.edit_clock, pref.device_id.as_str()) > (cur_clock, cur_dev.as_str())
            }
        };

        if should_apply {
            let seq = alloc_seq(&mut tx, auth.account_id).await?;
            head_seq = seq;
            let payload =
                serde_json::to_value(pref).map_err(|e| ApiError::bad_request(e.to_string()))?;
            append_change(&mut tx, auth.account_id, seq, "preference", &pref.key, &payload).await?;
            sqlx::query(
                "INSERT INTO preferences (account_id, key, value, edit_clock, device_id, seq)
                 VALUES ($1, $2, $3, $4, $5, $6)
                 ON CONFLICT (account_id, key) DO UPDATE
                 SET value = EXCLUDED.value,
                     edit_clock = EXCLUDED.edit_clock,
                     device_id = EXCLUDED.device_id,
                     seq = EXCLUDED.seq",
            )
            .bind(auth.account_id)
            .bind(&pref.key)
            .bind(&pref.value)
            .bind(pref.edit_clock)
            .bind(&pref.device_id)
            .bind(seq)
            .execute(&mut *tx)
            .await
            .map_err(ApiError::db)?;
        }
        acked_pref_clocks.push((pref.key.clone(), pref.edit_clock));
    }

    let response = SyncPushResponse {
        account_id: auth.account_id.to_string(),
        sync_epoch: sync_epoch.to_string(),
        accepted_seeds,
        acknowledged_event_ids: acked_event_ids,
        duplicate_events,
        acknowledged_undo_ids: acked_undo_ids,
        accepted_decks,
        conflicts,
        acknowledged_pref_clocks: acked_pref_clocks,
        head_seq,
        server_time: Utc::now().to_rfc3339(),
    };

    let resp_json =
        serde_json::to_value(&response).map_err(|e| ApiError::bad_request(e.to_string()))?;
    sqlx::query(
        "INSERT INTO sync_push_receipts (account_id, request_id, payload_hash, response_json)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id, request_id) DO NOTHING",
    )
    .bind(auth.account_id)
    .bind(request_id)
    .bind(payload_hash.as_slice())
    .bind(&resp_json)
    .execute(&mut *tx)
    .await
    .map_err(ApiError::db)?;

    tx.commit().await.map_err(ApiError::db)?;
    Ok(Json(response))
}

#[derive(Debug, Deserialize)]
pub struct PullQuery {
    #[serde(default)]
    pub since_seq: i64,
    pub snapshot_seq: Option<i64>,
    pub limit: Option<i64>,
}

pub async fn pull_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    Query(q): Query<PullQuery>,
) -> Result<Json<SyncPullResponse>, ApiError> {
    let auth = authenticate(&state.pool, &headers)
        .await
        .map_err(|_| ApiError::unauthorized())?;

    let limit = q.limit.unwrap_or(DEFAULT_PULL_LIMIT).clamp(1, MAX_PULL_LIMIT);
    if q.since_seq < 0 {
        return Err(ApiError::bad_request("since_seq 不能为负数"));
    }

    let mut tx = state.pool.begin().await.map_err(ApiError::db)?;
    sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
        .execute(&mut *tx)
        .await
        .map_err(ApiError::db)?;

    let acc_row = sqlx::query(
        "SELECT head_seq, sync_epoch FROM sync_accounts WHERE account_id = $1",
    )
    .bind(auth.account_id)
    .fetch_one(&mut *tx)
    .await
    .map_err(ApiError::db)?;
    let visible_head: i64 = acc_row.try_get("head_seq").map_err(ApiError::db)?;
    let sync_epoch: Uuid = acc_row.try_get("sync_epoch").map_err(ApiError::db)?;

    let snapshot_seq = q.snapshot_seq.unwrap_or(visible_head);
    if snapshot_seq < q.since_seq || snapshot_seq > visible_head {
        return Err(ApiError::bad_request(format!(
            "非法拉取区间：since_seq={}, snapshot_seq={}, head={}",
            q.since_seq, snapshot_seq, visible_head
        )));
    }

    let rows = sqlx::query(
        "SELECT seq, kind, entity_id, payload, created_at
         FROM sync_changes
         WHERE account_id = $1 AND seq > $2 AND seq <= $3
         ORDER BY seq ASC
         LIMIT $4",
    )
    .bind(auth.account_id)
    .bind(q.since_seq)
    .bind(snapshot_seq)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(ApiError::db)?;

    tx.commit().await.map_err(ApiError::db)?;

    let has_more = rows.len() as i64 > limit;
    let take_count = if has_more { limit as usize } else { rows.len() };

    let mut changes = Vec::with_capacity(take_count);
    for row in rows.into_iter().take(take_count) {
        let created_at: DateTime<Utc> = row.try_get("created_at").map_err(ApiError::db)?;
        changes.push(SyncChange {
            seq: row.try_get("seq").map_err(ApiError::db)?,
            kind: row.try_get("kind").map_err(ApiError::db)?,
            entity_id: row.try_get("entity_id").map_err(ApiError::db)?,
            payload: row.try_get("payload").map_err(ApiError::db)?,
            created_at: created_at.to_rfc3339(),
        });
    }

    let next_seq = if has_more {
        changes.last().map(|c| c.seq).unwrap_or(q.since_seq)
    } else {
        snapshot_seq
    };

    Ok(Json(SyncPullResponse {
        account_id: auth.account_id.to_string(),
        sync_epoch: sync_epoch.to_string(),
        changes,
        snapshot_seq,
        next_seq,
        has_more,
        server_time: Utc::now().to_rfc3339(),
    }))
}

fn decode_sha256_hex(hex_str: &str) -> Result<[u8; 32], ApiError> {
    if hex_str.len() != 64 || !hex_str.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(ApiError::bad_request("无效的 SHA-256 哈希路径"));
    }
    let mut out = [0u8; 32];
    for i in 0..32 {
        out[i] = u8::from_str_radix(&hex_str[i * 2..i * 2 + 2], 16)
            .map_err(|_| ApiError::bad_request("无效的十六进制字符"))?;
    }
    Ok(out)
}

pub async fn put_media_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    AxumPath(sha_hex): AxumPath<String>,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let auth = authenticate(&state.pool, &headers)
        .await
        .map_err(|_| ApiError::unauthorized())?;
    if body.is_empty() || body.len() > 12 * 1024 * 1024 {
        return Err(ApiError::bad_request("媒体大小必须在 1B 到 12 MiB 之间"));
    }
    let expected = decode_sha256_hex(&sha_hex.to_ascii_lowercase())?;
    let actual = sha256_bytes(&body);
    if actual != expected {
        return Err(ApiError::bad_request("上传媒体 SHA-256 校验不匹配"));
    }
    let mime = sniff_validated_media_mime(&body).ok_or_else(|| {
        ApiError::bad_request("不支持的媒体内容，仅接受合法 PNG/JPEG/WEBP/GIF 或 MP3/WAV/OGG/M4A")
    })?;

    sqlx::query(
        "INSERT INTO media_blobs (account_id, sha256, mime, bytes)
         VALUES ($1, $2, $3, $4)
         ON CONFLICT (account_id, sha256) DO UPDATE SET mime = EXCLUDED.mime",
    )
    .bind(auth.account_id)
    .bind(actual.as_slice())
    .bind(mime)
    .bind(body.as_ref())
    .execute(&state.pool)
    .await
    .map_err(ApiError::db)?;

    Ok(Json(serde_json::json!({
        "sha256": sha_hex.to_ascii_lowercase(),
        "mime": mime,
        "bytes": body.len(),
    })))
}

fn sniff_validated_media_mime(b: &[u8]) -> Option<&'static str> {
    if b.len() >= 8 && b.starts_with(b"\x89PNG\r\n\x1a\n") {
        return Some("image/png");
    }
    if b.len() >= 4 && b[0] == 0xFF && b[1] == 0xD8 && b[2] == 0xFF {
        return Some("image/jpeg");
    }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WEBP" {
        return Some("image/webp");
    }
    if b.len() >= 6 && (b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a")) {
        return Some("image/gif");
    }
    if b.len() >= 12 && &b[0..4] == b"RIFF" && &b[8..12] == b"WAVE" {
        return Some("audio/wav");
    }
    if (b.len() >= 3 && &b[0..3] == b"ID3") || (b.len() >= 4 && b[0] == 0xFF && (b[1] & 0xE0) == 0xE0) {
        return Some("audio/mpeg");
    }
    if b.len() >= 4 && &b[0..4] == b"OggS" {
        return Some("audio/ogg");
    }
    if b.len() >= 12 && &b[4..8] == b"ftyp" {
        return Some("audio/mp4");
    }
    None
}

pub async fn get_media_handler(
    State(state): State<Arc<ServerState>>,
    headers: HeaderMap,
    AxumPath(sha_hex): AxumPath<String>,
) -> Result<Response, ApiError> {
    let auth = authenticate(&state.pool, &headers)
        .await
        .map_err(|_| ApiError::unauthorized())?;
    let digest = decode_sha256_hex(&sha_hex.to_ascii_lowercase())?;

    let row = sqlx::query(
        "SELECT mime, bytes FROM media_blobs WHERE account_id = $1 AND sha256 = $2",
    )
    .bind(auth.account_id)
    .bind(digest.as_slice())
    .fetch_optional(&state.pool)
    .await
    .map_err(ApiError::db)?;

    let Some(row) = row else {
        return Err(ApiError::new(
            StatusCode::NOT_FOUND,
            "MEDIA_NOT_FOUND",
            "云端未找到该媒体文件",
            false,
        ));
    };
    let mime: String = row.try_get("mime").map_err(ApiError::db)?;
    let bytes: Vec<u8> = row.try_get("bytes").map_err(ApiError::db)?;

    Ok((
        StatusCode::OK,
        [
            (header::CONTENT_TYPE, mime),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff".to_string()),
            (
                header::CACHE_CONTROL,
                "private, max-age=31536000, immutable".to_string(),
            ),
        ],
        bytes,
    )
        .into_response())
}
