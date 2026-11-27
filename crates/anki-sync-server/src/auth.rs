use axum::http::HeaderMap;
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use sha2::{Digest, Sha256};
use sqlx::{PgPool, Row};
use subtle::ConstantTimeEq;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub struct AuthContext {
    pub account_id: Uuid,
    pub device_id: String,
}

pub fn sha256_bytes(input: &[u8]) -> [u8; 32] {
    let mut h = Sha256::new();
    h.update(input);
    let out = h.finalize();
    let mut arr = [0u8; 32];
    arr.copy_from_slice(&out);
    arr
}

pub fn hex_encode(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

pub fn mint_bearer_token() -> Result<(String, [u8; 32], String), String> {
    let mut id_bytes = [0u8; 12];
    let mut secret_bytes = [0u8; 32];
    getrandom::fill(&mut id_bytes).map_err(|e| format!("CSPRNG failed: {}", e))?;
    getrandom::fill(&mut secret_bytes).map_err(|e| format!("CSPRNG failed: {}", e))?;
    let token_id = format!("ak_{}", URL_SAFE_NO_PAD.encode(id_bytes));
    let secret = URL_SAFE_NO_PAD.encode(secret_bytes);
    let token_hash = sha256_bytes(secret.as_bytes());
    let full_token = format!("{}.{}", token_id, secret);
    Ok((token_id, token_hash, full_token))
}

/// Verifies `Authorization: Bearer <token_id>.<secret>` with 32-byte constant-time SHA-256 comparison.
/// Unknown token IDs still run a dummy constant-time compare to avoid timing side channels.
pub async fn authenticate(pool: &PgPool, headers: &HeaderMap) -> Result<AuthContext, ()> {
    let auth_header = headers
        .get(axum::http::header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .ok_or(())?;
    let raw = auth_header.strip_prefix("Bearer ").ok_or(())?.trim();
    let (token_id, secret) = raw.split_once('.').ok_or(())?;
    if token_id.is_empty() || secret.len() < 16 {
        return Err(());
    }

    let presented_hash = sha256_bytes(secret.as_bytes());
    let row = sqlx::query(
        "SELECT account_id, device_id, token_hash
         FROM sync_tokens
         WHERE token_id = $1 AND revoked_at IS NULL",
    )
    .bind(token_id)
    .fetch_optional(pool)
    .await
    .map_err(|_| ())?;

    let dummy = [0u8; 32];
    let Some(row) = row else {
        let _ = presented_hash.ct_eq(&dummy);
        return Err(());
    };

    let stored_hash: Vec<u8> = row.try_get("token_hash").map_err(|_| ())?;
    if stored_hash.len() != 32 {
        let _ = presented_hash.ct_eq(&dummy);
        return Err(());
    }
    let eq: bool = presented_hash.ct_eq(stored_hash.as_slice()).into();
    if !eq {
        return Err(());
    }

    let account_id: Uuid = row.try_get("account_id").map_err(|_| ())?;
    let device_id: String = row.try_get("device_id").map_err(|_| ())?;
    Ok(AuthContext {
        account_id,
        device_id,
    })
}
