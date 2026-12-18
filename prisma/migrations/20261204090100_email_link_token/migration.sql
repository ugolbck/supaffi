-- The password link an email carries, whose life starts when the email goes out.
ALTER TABLE "Email" ADD COLUMN "linkTokenId" TEXT;
