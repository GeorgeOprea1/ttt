import { eq } from "drizzle-orm";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { extractedStickers } from "@/db/schema";
import {
  dedupeAllowedUrls,
  fetchPreviewMedia,
  MediaFetchError,
} from "@/lib/tiktok/media";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

function isExplicitBrowserFormatUrl(url: string): boolean {
  try {
    const path = new URL(url).pathname.toLowerCase();
    return (
      path.endsWith(".jpeg") ||
      path.endsWith(".jpg") ||
      path.endsWith(".png") ||
      path.endsWith(".webp") ||
      path.endsWith(".awebp") ||
      path.endsWith(".gif") ||
      path.endsWith(".avif")
    );
  } catch {
    return false;
  }
}

export async function GET(
  request: Request,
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

  const reqUrl = new URL(request.url);
  const wantFull = reqUrl.searchParams.get("full") === "1";

  const previewFallbacks = Array.isArray(row.previewFallbackUrls) ? row.previewFallbackUrls : [];
  const originalFallbacks = Array.isArray(row.originalFallbackUrls) ? row.originalFallbackUrls : [];

  const candidates = wantFull
    ? dedupeAllowedUrls([
        row.originalUrl,
        ...originalFallbacks.filter(isExplicitBrowserFormatUrl),
        ...originalFallbacks,
        row.previewUrl,
        ...previewFallbacks,
      ])
    : dedupeAllowedUrls([
        row.previewUrl,
        ...previewFallbacks,
        ...originalFallbacks.filter(isExplicitBrowserFormatUrl),
        row.originalUrl,
        ...originalFallbacks,
      ]);

  try {
    const media = await fetchPreviewMedia(candidates);

    // Lazily populate true MIME/extension metadata if it wasn't known at extraction time
    const detectedForRecord = media.skippedOriginalFormat ?? media.format;
    if (!row.mimeType || !row.fileExtension) {
      void db
        .update(extractedStickers)
        .set({
          mimeType: detectedForRecord.mimeType,
          fileExtension: detectedForRecord.extension,
          isAnimated: row.isAnimated || detectedForRecord.isAnimated,
        })
        .where(eq(extractedStickers.id, row.id))
        .catch(() => {});
    }

    return new Response(Buffer.from(media.bytes), {
      status: 200,
      headers: {
        "Content-Type": media.format.mimeType,
        "Content-Length": String(media.bytes.byteLength),
        "Content-Disposition": "inline",
        "X-Content-Type-Options": "nosniff",
        "Cache-Control": "private, max-age=1800, stale-while-revalidate=3600",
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
    console.error("[GET /api/media/[id]/preview] Unexpected error:", err);
    return NextResponse.json({ ok: false, error: "Failed to load media preview." }, { status: 502 });
  }
}
