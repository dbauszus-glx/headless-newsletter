CREATE INDEX credentials_created_id ON credentials (created_at DESC, id);

CREATE INDEX subscribers_pending_retention ON subscribers
    (GREATEST(created_at, confirmation_requested_at, confirmation_delivery_expires_at), id)
    WHERE data->>'status' = 'pending';
