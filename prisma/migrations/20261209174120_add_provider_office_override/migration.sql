-- CreateTable
CREATE TABLE "ProviderOfficeOverride" (
    "id" TEXT NOT NULL,
    "providerId" TEXT NOT NULL,
    "date" TEXT NOT NULL,
    "half" TEXT NOT NULL,
    "office" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProviderOfficeOverride_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "ProviderOfficeOverride_providerId_date_half_key" ON "ProviderOfficeOverride"("providerId", "date", "half");

-- AddForeignKey
ALTER TABLE "ProviderOfficeOverride" ADD CONSTRAINT "ProviderOfficeOverride_providerId_fkey" FOREIGN KEY ("providerId") REFERENCES "Provider"("id") ON DELETE CASCADE ON UPDATE CASCADE;
