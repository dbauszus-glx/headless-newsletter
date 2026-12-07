ALTER TABLE subscribers ADD COLUMN erased_at timestamptz;

CREATE FUNCTION erased_subscriber_data(document jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE SET search_path FROM CURRENT AS $$
    SELECT jsonb_build_object('status', 'erased', 'consent', jsonb_strip_nulls(jsonb_build_object(
        'requestedAt', CASE WHEN document #>> '{consent,requestedAt}' ~ timestamp_pattern THEN document #>> '{consent,requestedAt}' END,
        'confirmedAt', CASE WHEN document #>> '{consent,confirmedAt}' ~ timestamp_pattern THEN document #>> '{consent,confirmedAt}' END,
        'withdrawnAt', CASE WHEN document #>> '{consent,withdrawnAt}' ~ timestamp_pattern THEN document #>> '{consent,withdrawnAt}' END,
        'version', CASE WHEN document #>> '{consent,version}' ~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,47}$' THEN document #>> '{consent,version}' END
    )))
    FROM (VALUES ('^[0-9]{4}-[0-9]{2}-[0-9]{2}([T ][0-9]{2}:[0-9]{2}:[0-9]{2}([.][0-9]{1,6})?(Z|[+-][0-9]{2}(:[0-9]{2})?))?$')) AS formats(timestamp_pattern);
$$;

ALTER TABLE subscribers
    DROP CONSTRAINT subscriber_email,
    DROP CONSTRAINT subscriber_status,
    ADD CONSTRAINT subscriber_identity CHECK ((
        (erased_at IS NOT NULL AND data = erased_subscriber_data(data))
        OR (erased_at IS NULL AND jsonb_typeof(data->'email') = 'string'
            AND length(data->>'email') <= 254
            AND (data->>'email') COLLATE "C" ~ '^([A-Za-z0-9_''+-]+[.])*[A-Za-z0-9_''+-]*[A-Za-z0-9_+-]@([A-Za-z0-9][A-Za-z0-9-]*[.])+[A-Za-z]{2,}$'
            AND jsonb_typeof(data->'status') = 'string'
            AND data->>'status' IN ('pending', 'subscribed', 'unsubscribed', 'bounced', 'complained'))
    ) IS TRUE);

DROP INDEX subscribers_email_unique;
CREATE UNIQUE INDEX subscribers_email_unique
    ON subscribers (lower((data->>'email') COLLATE "C")) WHERE erased_at IS NULL;

CREATE FUNCTION protect_erased_subscriber() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Erased subscriber records are immutable' USING ERRCODE = '55000';
END;
$$;

CREATE TRIGGER erased_subscriber_immutable BEFORE UPDATE OR DELETE ON subscribers
    FOR EACH ROW WHEN (OLD.erased_at IS NOT NULL) EXECUTE FUNCTION protect_erased_subscriber();

CREATE TABLE suppression_keys (
    id text PRIMARY KEY CHECK (id ~ '^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$'),
    verifier bytea NOT NULL CHECK (octet_length(verifier) = 32)
);

CREATE TABLE suppression_fingerprints (
    key_id text NOT NULL REFERENCES suppression_keys (id),
    fingerprint bytea NOT NULL CHECK (octet_length(fingerprint) = 32),
    PRIMARY KEY (key_id, fingerprint)
);

-- VOLATILE PL/pgSQL reads get a fresh snapshot after the lock is acquired.
-- The erasure operator holds the matching exclusive lock until commit.
CREATE FUNCTION subscription_identity_allowed(proofs jsonb) RETURNS boolean
LANGUAGE plpgsql VOLATILE SET search_path FROM CURRENT AS $$
BEGIN
    IF current_setting('transaction_isolation') <> 'read committed' THEN
        RAISE EXCEPTION 'Subscription identity checks require read committed isolation' USING ERRCODE = '55000';
    END IF;
    PERFORM pg_advisory_xact_lock_shared(187942112, 16);
    IF EXISTS (
        SELECT 1 FROM suppression_keys
        WHERE encode(verifier, 'hex') IS DISTINCT FROM proofs #>> ARRAY[id, 'verifier']
    ) THEN
        RAISE EXCEPTION 'Suppression keys are unavailable' USING ERRCODE = '55000';
    END IF;
    RETURN NOT EXISTS (
        SELECT 1 FROM jsonb_each(proofs) AS proof(key_id, value)
        JOIN suppression_fingerprints AS s ON s.key_id = proof.key_id
            AND s.fingerprint = decode(proof.value->>'fingerprint', 'hex')
    );
END;
$$;

DROP INDEX subscribers_pending_retention;
CREATE INDEX subscribers_pending_retention ON subscribers
    (GREATEST(created_at, confirmation_requested_at), id) WHERE data->>'status' = 'pending';
