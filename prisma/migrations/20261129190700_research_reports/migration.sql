-- CreateTable
CREATE TABLE "ResearchReport" (
    "id" TEXT NOT NULL PRIMARY KEY,
    "reportId" TEXT NOT NULL,
    "instrumentId" TEXT NOT NULL,
    "reportVersion" INTEGER NOT NULL,
    "createdAt" DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "origin" TEXT NOT NULL,
    "reportJson" TEXT NOT NULL,
    "qualityJson" TEXT NOT NULL,
    "idempotencyKey" TEXT,
    CONSTRAINT "ResearchReport_instrumentId_fkey" FOREIGN KEY ("instrumentId") REFERENCES "Instrument" ("id") ON DELETE CASCADE ON UPDATE CASCADE
);

-- CreateIndex
CREATE UNIQUE INDEX "ResearchReport_reportId_key" ON "ResearchReport"("reportId");

-- CreateIndex
CREATE UNIQUE INDEX "ResearchReport_instrumentId_idempotencyKey_key" ON "ResearchReport"("instrumentId", "idempotencyKey");

-- CreateIndex
CREATE INDEX "ResearchReport_instrumentId_createdAt_idx" ON "ResearchReport"("instrumentId", "createdAt");
