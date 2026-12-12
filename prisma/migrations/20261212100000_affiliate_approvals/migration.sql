-- Applications: a program can hold new affiliates until the Owner approves
-- them. Every existing affiliate is active, and no program holds signups.
CREATE TYPE "AffiliateStatus" AS ENUM ('PENDING', 'ACTIVE', 'DECLINED');

ALTER TABLE "Affiliate" ADD COLUMN "status" "AffiliateStatus" NOT NULL DEFAULT 'ACTIVE';

ALTER TABLE "Program" ADD COLUMN "approveAffiliates" BOOLEAN NOT NULL DEFAULT false;
