import { desc, gt } from "drizzle-orm";
import { NextResponse } from "next/server";
import { db } from "@/db";
import { extractionJobs } from "@/db/schema";
import { serializeRecentJob } from "@/lib/serializers";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const rows = await db
      .select()
      .from(extractionJobs)
      .where(gt(extractionJobs.stickersFound, 0))
      .orderBy(desc(extractionJobs.createdAt))
      .limit(5);

    return NextResponse.json({
      ok: true,
      jobs: rows.map(serializeRecentJob),
    });
  } catch (err) {
    console.error("[GET /api/jobs] Unexpected error:", err);
    return NextResponse.json(
      { ok: false, error: "Unable to load recent extractions." },
      { status: 500 }
    );
  }
}
