import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { extractedStickers } from "@/db/schema";
import {
  buildSingleFilename,
  dedupeAllowedUrls,
  fetchOriginalMedia,
  MediaFetchError,
} from "@/lib/tiktok/media";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

export async function GET(
  _request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    return NextResponse.json({ ok: false, error: "Invalid sticker ID." }, { status: 400 });
  }

  const [row] = await db
    .select()
    .from(extractedStickers)
    .where(eq(extractedStickers.id, id))
    .limit(1);

  if (!row) {
    return NextResponse.json({ ok: false, error: "Sticker not found." }, { status: 404 });
  }

  const candidates = dedupeAllowedUrls([
    row.originalUrl,
    ...(Array.isArray(row.originalFallbackUrls) ? row.originalFallbackUrls : []),
    row.previewUrl,
    ...(Array.isArray(row.previewFallbackUrls) ? row.previewFallbackUrls : []),
  ]);

  try {
    const media = await fetchOriginalMedia(candidates);
    const filename = buildSingleFilename({
      mediaType: row.mediaType,
      videoId: row.videoId,
      commentId: row.commentId,
      extension: media.format.extension,
    });

    // Update persisted metadata with exact observed values if missing
    if (
      row.mimeType !== media.format.mimeType ||
      row.fileExtension !== media.format.extension ||
      row.fileSizeBytes !== media.bytes.byteLength ||
      row.isAnimated !== media.format.isAnimated
    ) {
      void db
        .update(extractedStickers)
        .set({
          mimeType: media.format.mimeType,
          fileExtension: media.format.extension,
          fileSizeBytes: media.bytes.byteLength,
          isAnimated: media.format.isAnimated,
        })
        .where(eq(extractedStickers.id, row.id))
        .catch(() => {});
    }

    return new Response(Buffer.from(media.bytes), {
      status: 200,
      headers: {
        "Content-Type": media.format.mimeType,
        "Content-Length": String(media.bytes.byteLength),
        "Content-Disposition": `attachment; filename="${filename}"`,
        "X-Content-Type-Options": "nosniff",
        "X-Download-Mode": "single",
        "X-Download-Filename": filename,
        "Cache-Control": "no-store",
      },
    });
  } catch (err) {
    if (err instanceof MediaFetchError) {
      const status =
        err.reason === "NOT_FOUND"
          ? 404
          : err.reason === "EXPIRED_OR_FORBIDDEN"
            ? 410
            : err.reason === "RATE_LIMITED"
              ? 429
              : err.reason === "UNSUPPORTED_FORMAT"
                ? 415
                : 502;
      return NextResponse.json({ ok: false, error: err.message, reason: err.reason }, { status });
    }
    console.error("[GET /api/media/[id]/download] Unexpected error:", err);
    return NextResponse.json({ ok: false, error: "Failed to download media file." }, { status: 502 });
  }
}
