-- AlterTable
ALTER TABLE "NewsArticleInstrument" ADD COLUMN "classification" TEXT;
ALTER TABLE "NewsArticleInstrument" ADD COLUMN "evidenceJson" TEXT;

-- CreateTable
CREATE TABLE "NewsArticleAnalysis" (
    "articleId" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "sentimentStatus" TEXT NOT NULL DEFAULT 'pending',
    "sentimentLabel" TEXT,
    "sentimentConfidence" REAL,
    "sentimentJson" TEXT,
    "sentimentProvider" TEXT,
    "sentimentIsMock" BOOLEAN,
    "sentimentGeneratedAt" DATETIME,
    "eventStatus" TEXT NOT NULL DEFAULT 'pending',
    "eventsJson" TEXT,
    "eventProvider" TEXT,
    "eventIsMock" BOOLEAN,
    "eventGeneratedAt" DATETIME,
    "updatedAt" DATETIME NOT NULL,

    PRIMARY KEY ("articleId", "instrumentId"),
    CONSTRAINT "NewsArticleAnalysis_articleId_instrumentId_fkey" FOREIGN KEY ("articleId", "instrumentId") REFERENCES "NewsArticleInstrument" ("articleId", "instrumentId") ON DELETE CASCADE ON UPDATE CASCADE
);

-- RedefineTables
PRAGMA defer_foreign_keys=ON;
PRAGMA foreign_keys=OFF;
CREATE TABLE "new_NewsArticle" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "url" TEXT NOT NULL,
    "canonicalUrl" TEXT,
    "fingerprint" TEXT,
    "title" TEXT NOT NULL,
    "summary" TEXT,
    "publisher" TEXT NOT NULL,
    "publisherUrl" TEXT,
    "author" TEXT,
    "source" TEXT NOT NULL,
    "origin" TEXT,
    "region" TEXT,
    "regionsJson" TEXT,
    "publishedAt" DATETIME,
    "updatedAt" DATETIME,
    "language" TEXT,
    "fetchedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "lastFetchedAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);
INSERT INTO "new_NewsArticle" ("fetchedAt", "id", "publishedAt", "publisher", "region", "source", "summary", "title", "url") SELECT "fetchedAt", "id", "publishedAt", "publisher", "region", "source", "summary", "title", "url" FROM "NewsArticle";
DROP TABLE "NewsArticle";
ALTER TABLE "new_NewsArticle" RENAME TO "NewsArticle";
UPDATE "NewsArticle" SET "lastFetchedAt" = "fetchedAt";
CREATE UNIQUE INDEX "NewsArticle_url_key" ON "NewsArticle"("url");
CREATE UNIQUE INDEX "NewsArticle_canonicalUrl_key" ON "NewsArticle"("canonicalUrl");
CREATE UNIQUE INDEX "NewsArticle_fingerprint_key" ON "NewsArticle"("fingerprint");
CREATE INDEX "NewsArticle_publishedAt_idx" ON "NewsArticle"("publishedAt");
CREATE INDEX "NewsArticle_lastFetchedAt_idx" ON "NewsArticle"("lastFetchedAt");
PRAGMA foreign_keys=ON;
PRAGMA defer_foreign_keys=OFF;

-- CreateIndex
CREATE INDEX "NewsArticleAnalysis_instrumentId_sentimentLabel_idx" ON "NewsArticleAnalysis"("instrumentId", "sentimentLabel");

-- CreateIndex
CREATE INDEX "NewsArticleAnalysis_instrumentId_eventStatus_idx" ON "NewsArticleAnalysis"("instrumentId", "eventStatus");
