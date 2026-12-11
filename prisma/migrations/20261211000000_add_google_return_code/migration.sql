-- Code à usage unique pour le flux Google Sign-In redirect (iOS PWA).
-- TTL 60 secondes, consommation atomique, jamais de token d'accès en clair.

CREATE TABLE "google_return_codes" (
    "id" UUID NOT NULL,
    "code_hash" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "user_id" UUID,
    "challenge_token" TEXT,
    "challenge_status" TEXT,
    "challenge_email" TEXT,
    "challenge_full_name" TEXT,
    "challenge_expires_at" TIMESTAMPTZ,
    "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "expires_at" TIMESTAMPTZ NOT NULL,
    "consumed_at" TIMESTAMPTZ,

    CONSTRAINT "google_return_codes_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "google_return_codes_code_hash_key" ON "google_return_codes"("code_hash");
CREATE INDEX "google_return_codes_expires_at_idx" ON "google_return_codes"("expires_at");
