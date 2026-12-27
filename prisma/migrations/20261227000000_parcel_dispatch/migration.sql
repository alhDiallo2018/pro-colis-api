-- Demande envoyée à plusieurs chauffeurs proches : le premier qui accepte l'obtient.
CREATE TABLE "parcel_dispatches" (
  "id" UUID NOT NULL,
  "parcel_id" UUID NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'searching',
  "round" INTEGER NOT NULL DEFAULT 0,
  "latitude" DECIMAL(10,7) NOT NULL,
  "longitude" DECIMAL(10,7) NOT NULL,
  "vehicle_type" TEXT,
  "expires_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "updated_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "parcel_dispatches_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "parcel_dispatches_status_check" CHECK ("status" IN ('searching', 'accepted', 'expired', 'cancelled'))
);
CREATE TABLE "parcel_dispatch_offers" (
  "id" UUID NOT NULL,
  "dispatch_id" UUID NOT NULL,
  "driver_id" UUID NOT NULL,
  "round" INTEGER NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'pending',
  "distance_km" DECIMAL(6,1) NOT NULL,
  "counter_price" DECIMAL(12,2),
  "expires_at" TIMESTAMPTZ NOT NULL,
  "seen_at" TIMESTAMPTZ,
  "responded_at" TIMESTAMPTZ,
  "created_at" TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT "parcel_dispatch_offers_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "parcel_dispatch_offers_status_check" CHECK ("status" IN ('pending', 'countered', 'declined', 'accepted', 'expired', 'closed'))
);
CREATE UNIQUE INDEX "parcel_dispatches_parcel_id_key" ON "parcel_dispatches"("parcel_id");
CREATE INDEX "parcel_dispatches_status_expires_at_idx" ON "parcel_dispatches"("status", "expires_at");
CREATE UNIQUE INDEX "parcel_dispatch_offers_dispatch_id_driver_id_key" ON "parcel_dispatch_offers"("dispatch_id", "driver_id");
CREATE INDEX "parcel_dispatch_offers_driver_id_status_expires_at_idx" ON "parcel_dispatch_offers"("driver_id", "status", "expires_at");
ALTER TABLE "parcel_dispatches" ADD CONSTRAINT "parcel_dispatches_parcel_id_fkey" FOREIGN KEY ("parcel_id") REFERENCES "parcels"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "parcel_dispatch_offers" ADD CONSTRAINT "parcel_dispatch_offers_dispatch_id_fkey" FOREIGN KEY ("dispatch_id") REFERENCES "parcel_dispatches"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "parcel_dispatch_offers" ADD CONSTRAINT "parcel_dispatch_offers_driver_id_fkey" FOREIGN KEY ("driver_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;
