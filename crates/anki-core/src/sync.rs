use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::Path;
use std::time::Duration;

use reqwest::Client;
use uuid::Uuid;

use crate::db::{RemoteDeckChange, StateDb};
use crate::markdown::{resolve_safe_deck_path, scan_decks_dir, sha256_text, write_file_atomic};
use crate::media::{extract_content_addressed_media, mime_from_ext, sha256_hex};
use crate::models::{
    CoreError, CoreResult, DeckMutationOp, DeckPushItem, SyncPullResponse, SyncPushRequest,
    SyncPushResponse, SyncReport,
};
use anki_sync_proto::{DEFAULT_PULL_LIMIT, MAX_DECKS_PER_PUSH, MAX_EVENTS_PER_PUSH};

fn build_client() -> CoreResult<Client> {
    Client::builder()
        .timeout(Duration::from_secs(30))
        .build()
        .map_err(Into::into)
}

/// Write conflict backup cleanly OUTSIDE `decks/` into `data/conflicts/<safe_name>__<uuid>.md`
/// so `scan_decks_dir` NEVER parses backups or reassigns primary card IDs.
fn save_conflict_backup(
    conflicts_dir: &Path,
    deck_id: &str,
    label: &str,
    content: &str,
) -> CoreResult<String> {
    fs::create_dir_all(conflicts_dir)?;
    let safe_deck = deck_id.replace('/', "__").replace('\\', "__");
    let fname = format!("{}__{}__{}.md", safe_deck, label, Uuid::new_v4().simple());
    let path = conflicts_dir.join(&fname);
    write_file_atomic(&path, content)?;
    Ok(fname)
}

fn read_error_snippet(body: &str) -> String {
    body.chars().take(240).collect()
}

fn apply_remote_deck_to_disk(
    decks_dir: &Path,
    conflicts_dir: &Path,
    db: &StateDb,
    doc: &RemoteDeckChange,
    conflict_files: &mut Vec<String>,
) -> CoreResult<bool> {
    let baselines = db.get_sync_deck_baselines()?;
    let baseline = baselines.get(&doc.deck_id);
    let (_, target_path) = resolve_safe_deck_path(decks_dir, &doc.deck_id)?;

    if doc.deleted {
        if target_path.exists() {
            let live_raw = fs::read_to_string(&target_path)?;
            let live_hash = sha256_text(&live_raw);
            let known_hash = baseline.and_then(|b| b.last_synced_hash.as_deref());
            if known_hash != Some(live_hash.as_str()) {
                let bkp = save_conflict_backup(conflicts_dir, &doc.deck_id, "local-before-delete", &live_raw)?;
                conflict_files.push(bkp);
            }
            let _ = fs::remove_file(&target_path);
        }
        db.set_sync_deck_baseline(&doc.deck_id, None, doc.seq, true, &doc.updated_at)?;
        return Ok(true);
    }

    let Some(remote_content) = doc.content.as_deref() else {
        return Ok(false);
    };
    let remote_hash = doc
        .content_sha256
        .clone()
        .unwrap_or_else(|| sha256_text(remote_content));

    if target_path.exists() {
        let live_raw = fs::read_to_string(&target_path)?;
        let live_hash = sha256_text(&live_raw);
        if live_hash == remote_hash {
            db.set_sync_deck_baseline(
                &doc.deck_id,
                Some(&remote_hash),
                doc.seq,
                false,
                &doc.updated_at,
            )?;
            return Ok(false);
        }
        let known_hash = baseline.and_then(|b| b.last_synced_hash.as_deref());
        // Protect BOTH modified tracked files AND pre-existing untracked local files (known_hash == None)
        if known_hash != Some(live_hash.as_str()) {
            let bkp = save_conflict_backup(conflicts_dir, &doc.deck_id, "local", &live_raw)?;
            conflict_files.push(bkp);
        }
    }

    write_file_atomic(&target_path, remote_content)?;
    db.set_sync_deck_baseline(
        &doc.deck_id,
        Some(&remote_hash),
        doc.seq,
        false,
        &doc.updated_at,
    )?;
    Ok(true)
}

async fn upload_referenced_media(
    client: &Client,
    server_url: &str,
    token: &str,
    media_dir: &Path,
    decks_to_push: &[DeckPushItem],
) -> CoreResult<()> {
    let mut uploaded = HashSet::new();
    for d in decks_to_push {
        if let DeckMutationOp::Upsert { ref content, .. } = d.op {
            for (sha, fname) in extract_content_addressed_media(content) {
                if !uploaded.insert(sha.clone()) {
                    continue;
                }
                let path = media_dir.join(&fname);
                if !path.is_file() {
                    continue;
                }
                let bytes = fs::read(&path)?;
                if sha256_hex(&bytes) != sha {
                    continue;
                }
                let resp = client
                    .put(format!("{}/v1/media/{}", server_url, sha))
                    .bearer_auth(token)
                    .header(reqwest::header::CONTENT_TYPE, mime_from_ext(&fname))
                    .body(bytes)
                    .send()
                    .await?;
                if !resp.status().is_success() {
                    let code = resp.status().as_u16();
                    return Err(CoreError::External(format!(
                        "同步图片 {} 失败 (HTTP {})",
                        fname, code
                    )));
                }
            }
        }
    }
    Ok(())
}

async fn download_missing_media(
    client: &Client,
    server_url: &str,
    token: &str,
    media_dir: &Path,
    markdown: &str,
) -> CoreResult<()> {
    fs::create_dir_all(media_dir)?;
    for (sha, fname) in extract_content_addressed_media(markdown) {
        let dst = media_dir.join(&fname);
        if dst.is_file() {
            continue;
        }
        let resp = client
            .get(format!("{}/v1/media/{}", server_url, sha))
            .bearer_auth(token)
            .send()
            .await?;
        if resp.status().is_success() {
            let bytes = resp.bytes().await?;
            if sha256_hex(&bytes) == sha {
                let tmp = media_dir.join(format!(".{}.{}.tmp", sha, &Uuid::new_v4().simple().to_string()[..8]));
                fs::write(&tmp, &bytes)?;
                fs::rename(&tmp, &dst)?;
            }
        }
    }
    Ok(())
}

pub async fn run_bidirectional_sync(
    decks_dir: &Path,
    data_dir: &Path,
    media_dir: &Path,
    db: &std::sync::Mutex<StateDb>,
) -> CoreResult<SyncReport> {
    let conflicts_dir = data_dir.join("conflicts");

    let settings = {
        let guard = db.lock().unwrap();
        guard.get_settings()?
    };

    let server_url = settings.sync_server_url.trim().trim_end_matches('/').to_string();
    let token = settings.sync_token.trim().to_string();
    if server_url.is_empty() || token.is_empty() {
        return Err(CoreError::Validation(
            "尚未配置云同步服务地址或同步令牌，请先在设置中填写。".into(),
        ));
    }

    // Stamp any missing card IDs on disk before capturing push payload
    let parsed_decks = scan_decks_dir(decks_dir, true)?;

    let client = build_client()?;
    let mut pushed_events_total = 0usize;
    let mut pushed_undos_total = 0usize;
    let mut pushed_decks_total = 0usize;
    let mut conflict_files: Vec<String> = Vec::new();
    let mut latest_server_time: String;

    // --- 1. PUSH PHASE (chunked, idempotent, safe conflict handling) ---
    let (seeds, unsynced_events, unsynced_undos, baselines, dirty_pref) = {
        let guard = db.lock().unwrap();
        let seeds = guard.list_unsynced_seeds()?;
        let events = guard.list_unsynced_review_events(MAX_EVENTS_PER_PUSH)?;
        let undos = guard.list_unsynced_review_undos(MAX_EVENTS_PER_PUSH)?;
        let baselines = guard.get_sync_deck_baselines()?;
        let pref = guard.get_dirty_fsrs_preference()?;
        (seeds, events, undos, baselines, pref)
    };

    let mut local_disk_map: HashMap<String, (String, String)> = HashMap::new();
    let mut decks_to_push: Vec<DeckPushItem> = Vec::new();
    let mut present_deck_ids: HashSet<String> = HashSet::new();

    for d in &parsed_decks {
        present_deck_ids.insert(d.deck_id.clone());
        let raw = fs::read_to_string(&d.file_path)?;
        let hash = sha256_text(&raw);
        local_disk_map.insert(d.deck_id.clone(), (raw.clone(), hash.clone()));

        let base = baselines.get(&d.deck_id);
        let unchanged = base
            .map(|b| !b.deleted && b.last_synced_hash.as_deref() == Some(hash.as_str()))
            .unwrap_or(false);
        if !unchanged && decks_to_push.len() < MAX_DECKS_PER_PUSH {
            decks_to_push.push(DeckPushItem {
                deck_id: d.deck_id.clone(),
                base_seq: base.map(|b| b.last_synced_seq),
                base_sha256: base.and_then(|b| b.last_synced_hash.clone()),
                op: DeckMutationOp::Upsert {
                    content: raw,
                    content_sha256: hash,
                },
            });
        }
    }

    // Detect intentional local deck deletions against known synced baselines
    for (deck_id, base) in &baselines {
        if !base.deleted && !present_deck_ids.contains(deck_id) && decks_to_push.len() < MAX_DECKS_PER_PUSH {
            decks_to_push.push(DeckPushItem {
                deck_id: deck_id.clone(),
                base_seq: Some(base.last_synced_seq),
                base_sha256: base.last_synced_hash.clone(),
                op: DeckMutationOp::Delete,
            });
        }
    }

    let seed_ids: Vec<String> = seeds.iter().map(|s| s.card_id.clone()).collect();
    let has_push_work = !seeds.is_empty()
        || !unsynced_events.is_empty()
        || !unsynced_undos.is_empty()
        || !decks_to_push.is_empty()
        || dirty_pref.is_some();

    if has_push_work {
        // Upload missing content-addressed media blobs BEFORE publishing decks that reference them
        upload_referenced_media(&client, &server_url, &token, media_dir, &decks_to_push).await?;

        let push_req = SyncPushRequest {
            request_id: Uuid::new_v4().to_string(),
            seeds,
            review_events: unsynced_events,
            review_undos: unsynced_undos,
            decks: decks_to_push,
            preferences: dirty_pref.into_iter().collect(),
        };

        let resp_raw = client
            .post(format!("{}/v1/sync/push", server_url))
            .bearer_auth(&token)
            .json(&push_req)
            .send()
            .await?;

        if !resp_raw.status().is_success() {
            let code = resp_raw.status().as_u16();
            let body = resp_raw.text().await.unwrap_or_default();
            return Err(CoreError::External(format!(
                "同步推送失败 (HTTP {}): {}",
                code,
                read_error_snippet(&body)
            )));
        }
        let push_resp: SyncPushResponse = resp_raw.json().await?;
        pushed_events_total = push_resp.acknowledged_event_ids.len();
        pushed_undos_total = push_resp.acknowledged_undo_ids.len();
        pushed_decks_total = push_resp.accepted_decks.len();

        {
            let guard = db.lock().unwrap();
            guard.ensure_sync_identity(&server_url, &push_resp.account_id, &push_resp.sync_epoch)?;
            guard.mark_push_acked(
                &seed_ids,
                &push_resp.acknowledged_event_ids,
                &push_resp.acknowledged_undo_ids,
                &push_resp.acknowledged_pref_clocks,
                &push_resp.server_time,
            )?;
            for acc in &push_resp.accepted_decks {
                guard.set_sync_deck_baseline(
                    &acc.deck_id,
                    acc.content_sha256.as_deref(),
                    acc.new_seq,
                    acc.deleted,
                    &push_resp.server_time,
                )?;
            }
        }

        // Resolve push conflicts WITHOUT clobbering edits made on disk while request was in flight
        for conflict in &push_resp.conflicts {
            let (_, target_path) = resolve_safe_deck_path(decks_dir, &conflict.deck_id)?;
            let sent_hash = local_disk_map.get(&conflict.deck_id).map(|(_, h)| h.as_str());
            let live_raw = if target_path.exists() {
                Some(fs::read_to_string(&target_path)?)
            } else {
                None
            };
            let live_hash = live_raw.as_deref().map(sha256_text);

            if live_hash.as_deref() != sent_hash {
                // Local file was edited again during push -> keep live local file, park incoming remote copy!
                if let Some(ref remote_txt) = conflict.remote_content {
                    let bkp = save_conflict_backup(
                        &conflicts_dir,
                        &conflict.deck_id,
                        "remote-incoming",
                        remote_txt,
                    )?;
                    conflict_files.push(bkp);
                }
            } else {
                // Live file still equals what we sent -> park local version safely, adopt canonical remote!
                if let Some(ref local_txt) = live_raw {
                    if live_hash.as_deref() != conflict.remote_sha256.as_deref() {
                        let bkp = save_conflict_backup(
                            &conflicts_dir,
                            &conflict.deck_id,
                            "local",
                            local_txt,
                        )?;
                        conflict_files.push(bkp);
                    }
                }
                if conflict.remote_deleted {
                    let _ = fs::remove_file(&target_path);
                } else if let Some(ref remote_txt) = conflict.remote_content {
                    write_file_atomic(&target_path, remote_txt)?;
                }
                let guard = db.lock().unwrap();
                guard.set_sync_deck_baseline(
                    &conflict.deck_id,
                    conflict.remote_sha256.as_deref(),
                    conflict.remote_seq,
                    conflict.remote_deleted,
                    &conflict.remote_updated_at,
                )?;
            }
        }
    }

    // --- 2. PAGINATED PULL PHASE (strict fixed snapshot_seq & monotonic next_seq only) ---
    let mut cursor = {
        let guard = db.lock().unwrap();
        guard.get_settings()?.last_sync_seq
    };
    let mut snapshot_seq: Option<i64> = None;
    let mut pulled_changes_total = 0usize;
    let mut pulled_decks_total = 0usize;
    let mut replayed_cards_total = 0usize;

    loop {
        let mut query: Vec<(&str, String)> = vec![
            ("since_seq", cursor.to_string()),
            ("limit", DEFAULT_PULL_LIMIT.to_string()),
        ];
        if let Some(snap) = snapshot_seq {
            query.push(("snapshot_seq", snap.to_string()));
        }

        let resp_raw = client
            .get(format!("{}/v1/sync/pull", server_url))
            .query(&query)
            .bearer_auth(&token)
            .send()
            .await?;

        if !resp_raw.status().is_success() {
            let code = resp_raw.status().as_u16();
            let body = resp_raw.text().await.unwrap_or_default();
            return Err(CoreError::External(format!(
                "同步拉取失败 (HTTP {}): {}",
                code,
                read_error_snippet(&body)
            )));
        }
        let page: SyncPullResponse = resp_raw.json().await?;
        latest_server_time = page.server_time.clone();

        // Detect account/epoch switch and restart cleanly from seq=0 if changed
        let identity_reset = {
            let guard = db.lock().unwrap();
            guard.ensure_sync_identity(&server_url, &page.account_id, &page.sync_epoch)?
        };
        if identity_reset && cursor != 0 {
            cursor = 0;
            snapshot_seq = None;
            continue;
        }

        if page.next_seq < cursor || page.next_seq > page.snapshot_seq {
            return Err(CoreError::Validation(format!(
                "服务端返回无效同步游标：cursor={}, next_seq={}, snapshot_seq={}",
                cursor, page.next_seq, page.snapshot_seq
            )));
        }

        snapshot_seq = Some(page.snapshot_seq);
        pulled_changes_total += page.changes.len();

        // Atomic single-transaction DB apply (preferences + seeds + events + undos + replay + cursor)
        let (replayed, deck_changes) = {
            let guard = db.lock().unwrap();
            guard.apply_pull_page_atomic(&page.changes, page.next_seq, &page.server_time)?
        };
        replayed_cards_total += replayed;

        // Apply deck file updates outside DB transaction lock to avoid holding SQLite during file I/O
        for dc in &deck_changes {
            if let Some(ref content) = dc.content {
                let _ = download_missing_media(&client, &server_url, &token, media_dir, content).await;
            }
            let guard = db.lock().unwrap();
            if apply_remote_deck_to_disk(decks_dir, &conflicts_dir, &guard, dc, &mut conflict_files)? {
                pulled_decks_total += 1;
            }
        }

        cursor = page.next_seq;
        if !page.has_more {
            break;
        }
    }

    Ok(SyncReport {
        pushed_events: pushed_events_total,
        pushed_undos: pushed_undos_total,
        pulled_changes: pulled_changes_total,
        pushed_decks: pushed_decks_total,
        pulled_decks: pulled_decks_total,
        conflict_files,
        replayed_cards: replayed_cards_total,
        next_seq: cursor,
        synced_at: latest_server_time,
    })
}
