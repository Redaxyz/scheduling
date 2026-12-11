import { Prisma, PrismaClient } from "@prisma/client";
import { easternToday } from "./date";

// Ben takes over Emily's spot as Dr. Raffo's scribe, but doesn't start until
// November — so the record (already named Ben, with her template) keeps
// showing as "Emily" everywhere until Saturday, October 31st (Eastern).
// Reads only: lookups by name still match the stored "Ben".
const BEN_SHOWS_AS_EMILY_UNTIL = "2026-10-31";

// The database (Neon) sleeps when nobody has used the app for a while, and the
// first request after that can fail with "Can't reach database server" while
// it wakes up. Those queries never reached the database, so trying once more
// after a short wait is safe, writes included.
const UNREACHABLE = new Set(["P1001"]);
const RETRY_AFTER_MS = 1500;

function isUnreachable(e: unknown) {
  return (
    (e instanceof Prisma.PrismaClientKnownRequestError && UNREACHABLE.has(e.code)) ||
    (e instanceof Prisma.PrismaClientInitializationError &&
      (UNREACHABLE.has(e.errorCode ?? "") || e.message.includes("Can't reach database server")))
  );
}

function createClient() {
  return new PrismaClient({
    log: process.env.NODE_ENV === "development" ? ["warn", "error"] : ["error"],
  })
    .$extends({
      query: {
        async $allOperations({ args, query }) {
          try {
            return await query(args);
          } catch (e) {
            if (!isUnreachable(e)) throw e;
            await new Promise((resolve) => setTimeout(resolve, RETRY_AFTER_MS));
            return query(args);
          }
        },
      },
    })
    .$extends({
      result: {
        staff: {
          name: {
            needs: { name: true },
            compute: (s) => (s.name === "Ben" && easternToday() < BEN_SHOWS_AS_EMILY_UNTIL ? "Emily" : s.name),
          },
        },
      },
    });
}

const globalForPrisma = globalThis as unknown as {
  prisma: ReturnType<typeof createClient> | undefined;
};

export const prisma = globalForPrisma.prisma ?? createClient();

if (process.env.NODE_ENV !== "production") globalForPrisma.prisma = prisma;

// What a `prisma.$transaction(async (tx) => ...)` callback receives.
export type Tx = Omit<typeof prisma, "$extends" | "$transaction" | "$connect" | "$disconnect" | "$on">;
