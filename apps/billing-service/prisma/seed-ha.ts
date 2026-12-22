import { MeterStatus, PrismaClient } from "@prisma/client-billing";
import { PrismaClient as ContractClient } from "@prisma/client-contract";
import { PrismaClient as CatalogClient } from "@prisma/client-catalog";
import { PrismaClient as IdentityClient } from "@prisma/client-identity";

const prisma = new PrismaClient();
const contractPrisma = new ContractClient();
const catalogPrisma = new CatalogClient();
const identityPrisma = new IdentityClient();
const now = new Date();

const meterId = (n: number) =>
    `80000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const providerId = (n: number) =>
    `40000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const serviceId = (n: number) =>
    `61000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function main() {
    const meterInserts = [];

    for (let pNum = 1; pNum <= 10; pNum++) {
        // Mỗi BĐS tạo 1 đồng hồ điện và 1 đồng hồ nước sinh hoạt
        const elecMeterDbId = meterId((pNum - 1) * 2 + 1);
        const waterMeterDbId = meterId((pNum - 1) * 2 + 2);
        const elecServId = serviceId((pNum - 1) * 3 + 2);
        const waterServId = serviceId((pNum - 1) * 3 + 3);

        meterInserts.push({
            id: elecMeterDbId,
            providerId: providerId(pNum),
            serviceId: elecServId,
            name: `Đồng hồ điện sinh hoạt (BĐS ${pNum})`,
            unit: "kWh",
            status: "ACTIVE" as MeterStatus,
            createdAt: now,
            updatedAt: now,
        });

        meterInserts.push({
            id: waterMeterDbId,
            providerId: providerId(pNum),
            serviceId: waterServId,
            name: `Đồng hồ nước sinh hoạt (BĐS ${pNum})`,
            unit: "m³",
            status: "ACTIVE" as MeterStatus,
            createdAt: now,
            updatedAt: now,
        });
    }
    await prisma.meter.createMany({ data: meterInserts, skipDuplicates: true });
}

main()
    .catch((e) => {
        console.error("❌ Lỗi seed Billing Service:", e);
        process.exit(1);
    })
    .finally(async () => {
        await Promise.all([
            prisma.$disconnect(),
            contractPrisma.$disconnect(),
            catalogPrisma.$disconnect(),
            identityPrisma.$disconnect(),
        ]);
    });
