ALTER TABLE subscribers DROP CONSTRAINT subscriber_document_size;

-- Normalise fields changed by withdrawal, including absent consent, so every
-- previously valid document fits and withdrawal cannot consume metadata space.
ALTER TABLE subscribers ADD CONSTRAINT subscriber_document_size CHECK (
    octet_length(data::text) <= 65664
    AND octet_length(
        jsonb_set(
            jsonb_set(data, '{status}', '"pending"'),
            '{consent}',
            (CASE WHEN jsonb_typeof(data->'consent') = 'object'
                  THEN data->'consent' ELSE '{}'::jsonb END) - 'withdrawnAt'
        )::text
    ) <= 65551
);
