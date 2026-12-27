-- Initialiser les bases sans référentiel, sans réactiver une pièce désactivée.
INSERT INTO document_types (id, code, label, applies_to, sort_order, updated_at)
SELECT gen_random_uuid(), code, label, scope, rank, now()
FROM (VALUES ('driver_license', 'Permis de conduire', 'driver', 10),
             ('vehicle_registration', 'Carte grise', 'vehicle', 20),
             ('insurance', 'Assurance', 'vehicle', 30),
             ('id_card', 'Pièce d''identité (CNI)', 'driver', 40)) AS defaults(code,label,scope,rank)
WHERE NOT EXISTS (SELECT 1 FROM document_types WHERE applies_to IN ('driver','vehicle'))
ON CONFLICT (code) DO NOTHING;

CREATE INDEX identity_verifications_user_id_document_type_created_at_idx
ON identity_verifications (user_id, document_type, created_at);

-- Une même règle sert à la reprise des dossiers existants, aux décisions
-- individuelles et aux changements du référentiel. Les photos ne certifient
-- jamais un chauffeur. Si tout est facultatif, il faut au moins une pièce validée.
CREATE FUNCTION refresh_driver_verifications(owner_id uuid) RETURNS void LANGUAGE sql AS $$
  WITH latest AS (
    SELECT DISTINCT ON (user_id, document_type) user_id, document_type,
      status = 'approved' AND nullif(trim(document_front_url), '') IS NOT NULL
                          AND nullif(trim(document_back_url), '') IS NOT NULL AS valid
    FROM identity_verifications
    WHERE owner_id IS NULL OR user_id = owner_id
    ORDER BY user_id, document_type, created_at DESC, id DESC
  ), types AS (
    SELECT code, is_required FROM document_types
    WHERE is_active AND applies_to IN ('driver','vehicle') AND code <> 'vehicle_photo'
  ), decisions AS (
    SELECT u.id, count(*) FILTER (WHERE l.valid) > 0
        AND count(*) FILTER (WHERE t.is_required AND l.valid) =
            (SELECT count(*) FROM types WHERE is_required) AS verified
    FROM users u
    LEFT JOIN latest l ON l.user_id = u.id AND l.document_type IN (SELECT code FROM types)
    LEFT JOIN types t ON t.code = l.document_type
    WHERE u.role = 'driver' AND (owner_id IS NULL OR u.id = owner_id)
    GROUP BY u.id
  )
  UPDATE users u SET is_verified = d.verified, updated_at = now()
  FROM decisions d WHERE u.id = d.id AND u.is_verified IS DISTINCT FROM d.verified;
$$;

-- Le verrou partagé pris par les mutations de dossier évite qu'un changement
-- des pièces obligatoires soit croisé avec une validation encore non publiée.
CREATE FUNCTION document_policy_changed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_advisory_xact_lock(18704, 1);
  PERFORM refresh_driver_verifications(NULL);
  RETURN NULL;
END;
$$;
CREATE TRIGGER document_policy_changed
AFTER INSERT OR DELETE OR UPDATE OF is_active, is_required, applies_to, code ON document_types
FOR EACH STATEMENT EXECUTE FUNCTION document_policy_changed();

SELECT refresh_driver_verifications(NULL);
