CREATE TABLE "membership_plans" (
  "code" TEXT PRIMARY KEY CHECK ("code" IN ('business','driver')),
  "enabled" BOOLEAN NOT NULL DEFAULT false,
  "price_xof" INTEGER NOT NULL CHECK ("price_xof" >= 0 AND (NOT "enabled" OR "price_xof" > 0)),
  "duration_days" INTEGER NOT NULL CHECK ("duration_days" BETWEEN 1 AND 3650),
  "revision" INTEGER NOT NULL DEFAULT 1
);

-- Aucun prélèvement ni restriction sur un compte existant avant configuration.
INSERT INTO "membership_plans" ("code", "price_xof", "duration_days")
VALUES ('business', 0, 30), ('driver', 0, 30);

CREATE TABLE "membership_invoices" (
  "token" TEXT PRIMARY KEY,
  "user_id" UUID NOT NULL REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE,
  "plan" TEXT NOT NULL CHECK ("plan" IN ('business','driver')),
  "price_xof" INTEGER NOT NULL CHECK ("price_xof" > 0),
  "duration_days" INTEGER NOT NULL CHECK ("duration_days" BETWEEN 1 AND 3650),
  "revision" INTEGER NOT NULL,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "paid_at" TIMESTAMPTZ,
  "expires_at" TIMESTAMPTZ,
  "checkout_url" TEXT,
  CHECK (("paid_at" IS NULL AND "expires_at" IS NULL) OR
         ("paid_at" IS NOT NULL AND "expires_at" IS NOT NULL AND "expires_at" > "paid_at"))
);
CREATE INDEX "membership_invoices_user_id_plan_expires_at_idx" ON "membership_invoices" ("user_id", "plan", "expires_at");
CREATE INDEX "membership_invoices_plan_expires_at_idx" ON "membership_invoices" ("plan", "expires_at");
