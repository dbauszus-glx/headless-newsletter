ALTER TABLE subscribers
    ADD COLUMN confirmation_delivery_state text,
    ADD COLUMN confirmation_delivery_expires_at timestamptz,
    ADD COLUMN confirmation_delivery_attempts integer NOT NULL DEFAULT 0,
    ADD CONSTRAINT confirmation_delivery_state_valid CHECK (
        (confirmation_delivery_state IS NULL AND confirmation_delivery_expires_at IS NULL
            AND confirmation_delivery_attempts = 0)
        OR (confirmation_delivery_state IS NOT NULL
            AND confirmation_delivery_state IN ('sending', 'accepted', 'definitive_failure', 'ambiguous')
            AND confirmation_delivery_expires_at IS NOT NULL
            AND confirmation_delivery_attempts BETWEEN 1 AND 3)
    );

-- Previous versions did not record whether the provider accepted pending mail.
UPDATE subscribers AS s
SET confirmation_delivery_state = 'ambiguous',
    confirmation_delivery_expires_at = t.expires_at,
    confirmation_delivery_attempts = 1
FROM tokens AS t
WHERE s.data->>'status' = 'pending' AND s.data->>'confirmationTokenId' = t.id::text
  AND t.subscriber_id = s.id AND t.purpose = 'subscription_confirmation';
