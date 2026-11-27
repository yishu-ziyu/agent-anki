CREATE TABLE IF NOT EXISTS sync_accounts (
    account_id uuid PRIMARY KEY,
    label text NOT NULL DEFAULT 'default',
    sync_epoch uuid NOT NULL DEFAULT gen_random_uuid(),
    head_seq bigint NOT NULL DEFAULT 0 CHECK (head_seq >= 0),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS sync_tokens (
    token_id text PRIMARY KEY CHECK (token_id <> ''),
    account_id uuid NOT NULL REFERENCES sync_accounts(account_id),
    device_id text COLLATE "C" NOT NULL CHECK (device_id <> ''),
    token_hash bytea NOT NULL CHECK (octet_length(token_hash) = 32),
    label text NOT NULL DEFAULT '',
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);
CREATE INDEX IF NOT EXISTS idx_sync_tokens_account ON sync_tokens(account_id);

-- Unified immutable change log ordered strictly by per-account row-locked monotonic seq
CREATE TABLE IF NOT EXISTS sync_changes (
    account_id uuid NOT NULL REFERENCES sync_accounts(account_id),
    seq bigint NOT NULL CHECK (seq > 0),
    kind text NOT NULL CHECK (kind IN ('card_seed', 'review', 'review_undo', 'deck', 'preference')),
    entity_id text NOT NULL CHECK (entity_id <> ''),
    payload jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, seq)
);

CREATE TABLE IF NOT EXISTS card_seeds (
    account_id uuid NOT NULL,
    card_id text NOT NULL CHECK (card_id <> ''),
    state_json jsonb NOT NULL,
    schema_version integer NOT NULL DEFAULT 1 CHECK (schema_version > 0),
    seq bigint NOT NULL,
    PRIMARY KEY (account_id, card_id),
    FOREIGN KEY (account_id, seq) REFERENCES sync_changes(account_id, seq)
);

CREATE TABLE IF NOT EXISTS review_events (
    account_id uuid NOT NULL,
    event_id uuid NOT NULL,
    device_id text COLLATE "C" NOT NULL CHECK (device_id <> ''),
    card_id text NOT NULL CHECK (card_id <> ''),
    rating text NOT NULL CHECK (rating IN ('again', 'hard', 'good', 'easy')),
    reviewed_at timestamptz NOT NULL,
    reviewed_at_us bigint NOT NULL CHECK (reviewed_at_us >= 0),
    duration_ms bigint NOT NULL CHECK (duration_ms >= 0),
    prev_state jsonb NOT NULL,
    next_state jsonb NOT NULL,
    seq bigint NOT NULL,
    PRIMARY KEY (account_id, event_id),
    FOREIGN KEY (account_id, seq) REFERENCES sync_changes(account_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_review_events_replay
    ON review_events(account_id, card_id, reviewed_at_us, event_id);

CREATE TABLE IF NOT EXISTS review_undos (
    account_id uuid NOT NULL,
    undo_id uuid NOT NULL,
    target_event_id uuid NOT NULL,
    device_id text COLLATE "C" NOT NULL CHECK (device_id <> ''),
    created_at timestamptz NOT NULL,
    seq bigint NOT NULL,
    PRIMARY KEY (account_id, undo_id),
    UNIQUE (account_id, target_event_id),
    FOREIGN KEY (account_id, target_event_id) REFERENCES review_events(account_id, event_id),
    FOREIGN KEY (account_id, seq) REFERENCES sync_changes(account_id, seq)
);

CREATE TABLE IF NOT EXISTS decks (
    account_id uuid NOT NULL,
    deck_id text NOT NULL CHECK (deck_id <> ''),
    content text,
    content_sha256 bytea CHECK (content_sha256 IS NULL OR octet_length(content_sha256) = 32),
    deleted_at timestamptz,
    updated_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    updated_by_device text COLLATE "C" NOT NULL CHECK (updated_by_device <> ''),
    seq bigint NOT NULL,
    PRIMARY KEY (account_id, deck_id),
    FOREIGN KEY (account_id, seq) REFERENCES sync_changes(account_id, seq),
    CHECK (
        (deleted_at IS NULL AND content IS NOT NULL AND content_sha256 IS NOT NULL)
        OR
        (deleted_at IS NOT NULL AND content IS NULL AND content_sha256 IS NULL)
    )
);

CREATE TABLE IF NOT EXISTS preferences (
    account_id uuid NOT NULL,
    key text COLLATE "C" NOT NULL CHECK (key = 'fsrsConfig'),
    value jsonb NOT NULL,
    edit_clock bigint NOT NULL CHECK (edit_clock > 0),
    device_id text COLLATE "C" NOT NULL CHECK (device_id <> ''),
    seq bigint NOT NULL,
    PRIMARY KEY (account_id, key),
    FOREIGN KEY (account_id, seq) REFERENCES sync_changes(account_id, seq)
);

-- Idempotent push receipt cache keyed by (account_id, request_id)
CREATE TABLE IF NOT EXISTS sync_push_receipts (
    account_id uuid NOT NULL REFERENCES sync_accounts(account_id),
    request_id uuid NOT NULL,
    payload_hash bytea NOT NULL CHECK (octet_length(payload_hash) = 32),
    response_json jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, request_id)
);
