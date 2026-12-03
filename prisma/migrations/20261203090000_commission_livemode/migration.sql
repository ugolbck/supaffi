-- Whether a commission's sale was made in live mode. Rows written before this
-- are taken as live: the column did not exist to say otherwise.
ALTER TABLE "Commission" ADD COLUMN "livemode" BOOLEAN NOT NULL DEFAULT true;

-- Except a Polar sandbox product's, which can only ever have made test sales.
-- Stripe's flag was not kept, so its older rows stay live.
UPDATE "Commission" c
SET "livemode" = false
FROM "Merchant" m
WHERE c."merchantId" = m."id"
  AND m."paymentProvider" = 'POLAR'
  AND m."paymentSandbox" = true;
