import { asc, eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { extractedStickers, extractionJobs } from "@/db/schema";
import { serializeJob, serializeSticker } from "@/lib/serializers";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: "Invalid extraction ID." }, { status: 400 });
  }

  try {
    const [jobRow] = await db
      .select()
      .from(extractionJobs)
      .where(eq(extractionJobs.id, id))
      .limit(1);

    if (!jobRow) {
      return NextResponse.json({ ok: false, error: "Extraction session not found." }, { status: 404 });
    }

    const stickerRows = await db
      .select()
      .from(extractedStickers)
      .where(eq(extractedStickers.jobId, jobRow.id))
      .orderBy(asc(extractedStickers.sortOrder));

    const stickers = stickerRows.map(serializeSticker);
    return NextResponse.json({
      ok: true,
      job: serializeJob(jobRow, stickers),
      stickers,
    });
  } catch (err) {
    console.error("[GET /api/jobs/[id]] Unexpected error:", err);
    return NextResponse.json(
      { ok: false, error: "Failed to load extraction session." },
      { status: 500 }
    );
  }
}
