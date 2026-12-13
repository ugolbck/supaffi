-- Fixed and tiered rewards. Every existing program keeps paying a percentage
-- and has no tiers.
CREATE TYPE "CommissionType" AS ENUM ('PERCENTAGE', 'FIXED');

ALTER TABLE "Program" ADD COLUMN "commissionType" "CommissionType" NOT NULL DEFAULT 'PERCENTAGE',
ADD COLUMN "fixedCommissionAmount" DECIMAL(18,2),
ADD COLUMN "fixedCommissionCurrency" TEXT;

CREATE TABLE "RewardTier" (
    "id" TEXT NOT NULL,
    "programId" TEXT NOT NULL,
    "minCustomers" INTEGER NOT NULL,
    "value" DECIMAL(18,2) NOT NULL,

    CONSTRAINT "RewardTier_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "RewardTier_programId_minCustomers_key" ON "RewardTier"("programId", "minCustomers");

ALTER TABLE "RewardTier" ADD CONSTRAINT "RewardTier_programId_fkey" FOREIGN KEY ("programId") REFERENCES "Program"("id") ON DELETE CASCADE ON UPDATE CASCADE;
