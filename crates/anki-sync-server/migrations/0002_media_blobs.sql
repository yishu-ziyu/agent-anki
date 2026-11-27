-- Content-addressed binary media storage for screenshots and Image Occlusion cards
CREATE TABLE IF NOT EXISTS media_blobs (
    account_id uuid NOT NULL REFERENCES sync_accounts(account_id),
    sha256 bytea NOT NULL CHECK (octet_length(sha256) = 32),
    mime text NOT NULL CHECK (mime <> ''),
    bytes bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    PRIMARY KEY (account_id, sha256)
);
