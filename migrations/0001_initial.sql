CREATE TABLE subscribers (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT subscriber_document CHECK (jsonb_typeof(data) = 'object'),
    CONSTRAINT subscriber_document_size CHECK (octet_length(data::text) <= 65536),
    CONSTRAINT subscriber_email CHECK ((
        jsonb_typeof(data->'email') = 'string'
        AND length(data->>'email') <= 254
        AND (data->>'email') COLLATE "C" ~ '^([A-Za-z0-9_''+-]+[.])*[A-Za-z0-9_''+-]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*[.])+[A-Za-z]{2,}$'
    ) IS TRUE),
    CONSTRAINT subscriber_status CHECK ((
        jsonb_typeof(data->'status') = 'string'
        AND data->>'status' IN ('pending', 'subscribed', 'unsubscribed', 'bounced', 'complained')
    ) IS TRUE),
    CONSTRAINT subscriber_metadata CHECK (NOT (data ? 'metadata') OR jsonb_typeof(data->'metadata') = 'object'),
    CONSTRAINT subscriber_preferences CHECK (NOT (data ? 'preferences') OR jsonb_typeof(data->'preferences') = 'object'),
    CONSTRAINT subscriber_consent CHECK (NOT (data ? 'consent') OR jsonb_typeof(data->'consent') = 'object')
);

CREATE UNIQUE INDEX subscribers_email_unique ON subscribers (lower((data->>'email') COLLATE "C"));
CREATE INDEX subscribers_status_id ON subscribers ((data->>'status'), id);

CREATE TABLE campaigns (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    idempotency_key text NOT NULL UNIQUE CHECK (idempotency_key <> ''),
    state text NOT NULL DEFAULT 'draft'
        CHECK (state IN ('draft', 'approved', 'sending', 'paused', 'completed', 'cancelled')),
    data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE deliveries (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    campaign_id uuid NOT NULL REFERENCES campaigns (id),
    subscriber_id uuid NOT NULL REFERENCES subscribers (id),
    state text NOT NULL DEFAULT 'pending'
        CHECK (state IN ('pending', 'claimed', 'sending', 'accepted', 'delivered', 'skipped', 'failed', 'ambiguous')),
    lease_owner uuid,
    lease_expires_at timestamptz,
    data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (campaign_id, subscriber_id),
    CHECK ((lease_owner IS NULL) = (lease_expires_at IS NULL))
);

CREATE INDEX deliveries_campaign_state_id ON deliveries (campaign_id, state, id);
CREATE INDEX deliveries_subscriber_id ON deliveries (subscriber_id);

CREATE TABLE subscription_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subscriber_id uuid NOT NULL REFERENCES subscribers (id),
    data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX subscription_events_subscriber_id ON subscription_events (subscriber_id);

CREATE TABLE credentials (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    scopes text[] NOT NULL CHECK (cardinality(scopes) > 0 AND array_position(scopes, NULL) IS NULL),
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (expires_at > created_at),
    CHECK (revoked_at IS NULL OR revoked_at >= created_at)
);

CREATE TABLE tokens (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subscriber_id uuid NOT NULL REFERENCES subscribers (id),
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    purpose text NOT NULL CHECK (purpose = 'subscription_confirmation'),
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz,
    data jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(data) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (expires_at > created_at),
    CHECK (consumed_at IS NULL OR (consumed_at >= created_at AND consumed_at < expires_at))
);

CREATE INDEX tokens_subscriber_id ON tokens (subscriber_id);

CREATE TABLE audit_events (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE FUNCTION reject_event_mutation() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Event records are append-only' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER subscription_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON subscription_events
    FOR EACH STATEMENT EXECUTE FUNCTION reject_event_mutation();

CREATE TRIGGER audit_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON audit_events
    FOR EACH STATEMENT EXECUTE FUNCTION reject_event_mutation();
