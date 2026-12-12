-- Commissions after fees: a program can earn on the sale minus the payment
-- provider's fee, and each commission records the fee it took off.
ALTER TABLE "Program" ADD COLUMN "afterFees" BOOLEAN NOT NULL DEFAULT false;

ALTER TABLE "Commission" ADD COLUMN "afterFees" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "paymentFee" DECIMAL(18,2),
ADD COLUMN "feeTakenOff" DECIMAL(18,2);
