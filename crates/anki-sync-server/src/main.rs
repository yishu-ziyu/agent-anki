mod auth;
mod handlers;

use std::env;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use anki_sync_proto::MAX_PUSH_BODY_BYTES;
use axum::extract::DefaultBodyLimit;
use axum::routing::{get, post, put};
use axum::Router;
use sqlx::postgres::PgPoolOptions;
use tower_http::limit::RequestBodyLimitLayer;
use tower_http::trace::TraceLayer;
use uuid::Uuid;

use crate::auth::mint_bearer_token;
use crate::handlers::{
    get_media_handler, health_handler, pull_handler, push_handler, put_media_handler, ServerState,
};

fn get_flag(args: &[String], name: &str) -> Option<String> {
    args.iter()
        .position(|a| a == name)
        .and_then(|i| args.get(i + 1))
        .cloned()
}

#[tokio::main]
async fn main() -> Result<(), Box<dyn std::error::Error>> {
    tracing_subscriber::fmt()
        .with_env_filter(
            env::var("RUST_LOG").unwrap_or_else(|_| "anki_sync_server=info,tower_http=info".into()),
        )
        .init();

    let args: Vec<String> = env::args().skip(1).collect();
    let cmd = args.first().map(String::as_str).unwrap_or("serve");

    let db_url = get_flag(&args, "--database-url")
        .or_else(|| env::var("DATABASE_URL").ok())
        .unwrap_or_else(|| "postgres://127.0.0.1:5439/agent_anki_sync".into());

    let pool = PgPoolOptions::new()
        .max_connections(16)
        .acquire_timeout(Duration::from_secs(10))
        .connect(&db_url)
        .await?;

    sqlx::migrate!("./migrations").run(&pool).await?;

    match cmd {
        "migrate" => {
            println!("PostgreSQL 16 migrations applied cleanly.");
        }
        "provision" => {
            let label = get_flag(&args, "--label").unwrap_or_else(|| "primary".into());
            let device_id = get_flag(&args, "--device")
                .unwrap_or_else(|| Uuid::new_v4().to_string());
            let account_id = match get_flag(&args, "--account") {
                Some(raw) => Uuid::parse_str(&raw)?,
                None => {
                    let id = Uuid::new_v4();
                    sqlx::query(
                        "INSERT INTO sync_accounts (account_id, label) VALUES ($1, $2)",
                    )
                    .bind(id)
                    .bind(&label)
                    .execute(&pool)
                    .await?;
                    id
                }
            };

            let (token_id, token_hash, full_token) = mint_bearer_token()?;
            sqlx::query(
                "INSERT INTO sync_tokens (token_id, account_id, device_id, token_hash, label)
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(&token_id)
            .bind(account_id)
            .bind(&device_id)
            .bind(token_hash.as_slice())
            .bind(&label)
            .execute(&pool)
            .await?;

            // Print JSON once for operator/script capture (token secret is never stored plaintext)
            println!(
                "{}",
                serde_json::to_string_pretty(&serde_json::json!({
                    "accountId": account_id.to_string(),
                    "deviceId": device_id,
                    "tokenId": token_id,
                    "token": full_token,
                }))?
            );
        }
        "serve" => {
            let bind_raw = get_flag(&args, "--bind")
                .or_else(|| env::var("BIND_ADDR").ok())
                .unwrap_or_else(|| "127.0.0.1:8787".into());
            let addr: SocketAddr = bind_raw.parse()?;

            let state = Arc::new(ServerState { pool });
            let media_routes = Router::new()
                .route("/v1/media/{sha256}", put(put_media_handler).get(get_media_handler))
                .layer(DefaultBodyLimit::max(13 * 1024 * 1024))
                .layer(RequestBodyLimitLayer::new(13 * 1024 * 1024));
            let sync_routes = Router::new()
                .route("/health", get(health_handler))
                .route("/v1/sync/push", post(push_handler))
                .route("/v1/sync/pull", get(pull_handler))
                .layer(DefaultBodyLimit::max(MAX_PUSH_BODY_BYTES))
                .layer(RequestBodyLimitLayer::new(MAX_PUSH_BODY_BYTES));
            let app = Router::new()
                .merge(sync_routes)
                .merge(media_routes)
                .layer(TraceLayer::new_for_http())
                .with_state(state);

            tracing::info!("anki-sync-server listening on http://{}", addr);
            let listener = tokio::net::TcpListener::bind(addr).await?;
            axum::serve(listener, app).await?;
        }
        _ => {
            eprintln!("Usage:");
            eprintln!("  anki-sync-server migrate [--database-url URL]");
            eprintln!("  anki-sync-server provision [--account UUID] [--device NAME] [--label NAME]");
            eprintln!("  anki-sync-server serve [--bind 127.0.0.1:8787] [--database-url URL]");
            std::process::exit(1);
        }
    }

    Ok(())
}
