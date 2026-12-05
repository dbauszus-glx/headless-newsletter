ALTER TABLE credentials ADD COLUMN last_used_at timestamptz;

-- One shared fixed window across all application instances.
CREATE TABLE auth_failure_audit_window (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    window_start timestamptz NOT NULL,
    event_count integer NOT NULL CHECK (event_count BETWEEN 1 AND 20)
);
