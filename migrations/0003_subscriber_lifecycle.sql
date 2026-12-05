ALTER TABLE subscribers ADD COLUMN confirmation_requested_at timestamptz;

ALTER TABLE tokens DROP CONSTRAINT tokens_purpose_check;
ALTER TABLE tokens ADD CONSTRAINT tokens_purpose_check
    CHECK (purpose IN ('subscription_confirmation', 'unsubscribe'));
ALTER TABLE tokens ADD CONSTRAINT unsubscribe_token_reusable
    CHECK (purpose <> 'unsubscribe' OR consumed_at IS NULL);

CREATE INDEX tokens_expires_at ON tokens (expires_at);
CREATE INDEX subscription_events_subscriber_page ON subscription_events (subscriber_id, created_at DESC, id DESC);
DROP INDEX subscription_events_subscriber_id;

-- One row per endpoint group. Window rollover never requires a cleanup job.
CREATE TABLE subscription_request_budgets (
    action text PRIMARY KEY CHECK (action IN ('subscribe', 'confirm', 'unsubscribe')),
    window_start timestamptz NOT NULL,
    request_count integer NOT NULL CHECK (request_count > 0)
);
