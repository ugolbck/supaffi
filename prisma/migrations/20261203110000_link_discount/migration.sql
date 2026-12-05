-- A program can apply its discount through affiliate links. Off for every
-- existing program.
ALTER TABLE "Program" ADD COLUMN "linkDiscount" BOOLEAN NOT NULL DEFAULT false;
