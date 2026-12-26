-- Le profil complète le rôle client. Aucun compte ou envoi existant n'est modifié.
CREATE TABLE "business_profiles" (
  "user_id" UUID PRIMARY KEY REFERENCES "users"("id") ON DELETE CASCADE,
  "company_name" TEXT NOT NULL,
  "contact_email" TEXT NOT NULL,
  "address" TEXT NOT NULL,
  "registration_number" TEXT,
  "status" TEXT NOT NULL DEFAULT 'pending' CHECK ("status" IN ('pending','approved','rejected')),
  "review_note" TEXT,
  "reviewed_by_id" UUID REFERENCES "users"("id") ON DELETE SET NULL,
  "reviewed_at" TIMESTAMPTZ,
  "submitted_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX "business_profiles_status_submitted_at_idx" ON "business_profiles"("status","submitted_at");
