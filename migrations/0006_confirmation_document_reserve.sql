ALTER TABLE subscribers DROP CONSTRAINT subscriber_document_size;

-- Reserve space for withdrawal and for a retry with the longest allowed
-- consent version and source, even if a legacy record has no consent or token.
-- The 300-byte increase admits every document valid under migration 0004.
ALTER TABLE subscribers ADD CONSTRAINT subscriber_document_size CHECK (
    octet_length(data::text) <= 65964
    AND octet_length(
        jsonb_set(
            jsonb_set(data, '{status}', '"pending"'),
            '{consent}',
            (CASE WHEN jsonb_typeof(data->'consent') = 'object'
                  THEN data->'consent' ELSE '{}'::jsonb END) - 'withdrawnAt'
        )::text
    ) <= 65851
    AND octet_length(
        (data || jsonb_build_object(
            'status', 'pending',
            'confirmationTokenId', '00000000-0000-0000-0000-000000000000',
            'consent', jsonb_build_object(
                'requestedAt', repeat('x', 40),
                'source', repeat('x', 80),
                'version', repeat('x', 48)
            )
        ))::text
    ) <= 65851
);
