-- A program can apply its discount through affiliate links, and show a
-- banner saying so. Off for every existing program.
ALTER TABLE "Program" ADD COLUMN "linkDiscount" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "discountBanner" BOOLEAN NOT NULL DEFAULT false;
