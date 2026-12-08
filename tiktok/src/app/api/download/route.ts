import { asc, eq, inArray } from "drizzle-orm";
import JSZip from "jszip";
import { NextResponse } from "next/server";
import { z } from "zod";
import { db } from "@/db";
import { extractedStickers, type ExtractedStickerRow } from "@/db/schema";
import {
  buildSingleFilename,
  buildZipArchiveFilename,
  buildZipEntryFilename,
  dedupeAllowedUrls,
  fetchOriginalMedia,
  mapWithConcurrency,
  MAX_TOTAL_ZIP_BYTES,
  MediaFetchError,
  type FetchedMediaResult,
} from "@/lib/tiktok/media";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const MAX_ITEMS_PER_DOWNLOAD = 100;

const downloadIdsSchema = z
  .array(z.string().uuid("Invalid sticker identifier."))
  .min(1, "Select at least one sticker to download.")
  .max(
    MAX_ITEMS_PER_DOWNLOAD,
    `You can download up to ${MAX_ITEMS_PER_DOWNLOAD} stickers at a time. Please select fewer items.`
  );

function getCandidates(row: ExtractedStickerRow): string[] {
  return dedupeAllowedUrls([
    row.originalUrl,
    ...(Array.isArray(row.originalFallbackUrls) ? row.originalFallbackUrls : []),
    row.previewUrl,
    ...(Array.isArray(row.previewFallbackUrls) ? row.previewFallbackUrls : []),
  ]);
}

async function handleDownloadRequest(stickerIds: string[]): Promise<Response> {
  const parsed = downloadIdsSchema.safeParse(stickerIds);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? "Please select at least one valid sticker.";
    return NextResponse.json({ ok: false, error: message }, { status: 400 });
  }

  const uniqueIds = Array.from(new Set(parsed.data));

  const rows = await db
    .select()
    .from(extractedStickers)
    .where(inArray(extractedStickers.id, uniqueIds))
    .orderBy(asc(extractedStickers.sortOrder));

  if (rows.length === 0) {
    return NextResponse.json(
      {
        ok: false,
        error: "None of the selected stickers were found. Please re-extract the video and try again.",
      },
      { status: 404 }
    );
  }

  // Single selection: deliver the original file directly (no ZIP wrapper)
  if (rows.length === 1) {
    const row = rows[0];
    try {
      const media = await fetchOriginalMedia(getCandidates(row));
      const filename = buildSingleFilename({
        mediaType: row.mediaType,
        videoId: row.videoId,
        commentId: row.commentId,
        extension: media.format.extension,
      });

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
          "X-Download-Succeeded": "1",
          "X-Download-Failed": "0",
          "Cache-Control": "no-store",
        },
      });
    } catch (err) {
      const message =
        err instanceof MediaFetchError
          ? err.message
          : "Could not download the selected sticker from TikTok's CDN.";
      const status =
        err instanceof MediaFetchError && err.reason === "RATE_LIMITED"
          ? 429
          : err instanceof MediaFetchError && err.reason === "EXPIRED_OR_FORBIDDEN"
            ? 410
            : err instanceof MediaFetchError && err.reason === "UNSUPPORTED_FORMAT"
              ? 415
              : 502;
      return NextResponse.json({ ok: false, error: message }, { status });
    }
  }

  // Multiple selections: fetch originals concurrently and bundle into a lossless ZIP archive
  type FetchOutcome =
    | { ok: true; row: ExtractedStickerRow; media: FetchedMediaResult }
    | { ok: false; row: ExtractedStickerRow; reason: string; code?: string };

  const outcomes = await mapWithConcurrency<ExtractedStickerRow, FetchOutcome>(
    rows,
    6,
    async (row) => {
      try {
        const media = await fetchOriginalMedia(getCandidates(row));
        return { ok: true, row, media };
      } catch (err) {
        if (err instanceof MediaFetchError) {
          return { ok: false, row, reason: err.message, code: err.reason };
        }
        return { ok: false, row, reason: "Unexpected network error." };
      }
    }
  );

  const zip = new JSZip();
  const usedNames = new Set<string>();
  const failed: Array<{ id: string; commentId: string; reason: string; code?: string }> = [];
  let succeededCount = 0;
  let totalBytes = 0;

  for (let i = 0; i < outcomes.length; i++) {
    const item = outcomes[i];
    if (!item.ok) {
      failed.push({
        id: item.row.id,
        commentId: item.row.commentId,
        reason: item.reason,
        code: item.code,
      });
      continue;
    }

    if (totalBytes + item.media.bytes.byteLength > MAX_TOTAL_ZIP_BYTES) {
      failed.push({
        id: item.row.id,
        commentId: item.row.commentId,
        reason: "Skipped to stay within the 150 MB archive limit. Download in a smaller batch.",
        code: "TOO_LARGE",
      });
      continue;
    }

    const entryName = buildZipEntryFilename({
      index: succeededCount,
      totalCount: rows.length,
      mediaType: item.row.mediaType,
      commentId: item.row.commentId,
      stickerId: item.row.stickerId,
      extension: item.media.format.extension,
      usedNames,
    });

    zip.file(entryName, item.media.bytes, { compression: "STORE" });
    totalBytes += item.media.bytes.byteLength;
    succeededCount += 1;
  }

  if (succeededCount === 0) {
    const allRateLimited = failed.every((f) => f.code === "RATE_LIMITED");
    const allExpired = failed.every((f) => f.code === "EXPIRED_OR_FORBIDDEN");
    const error = allRateLimited
      ? "TikTok's CDN rate-limited all selected downloads. Please wait a moment and try again."
      : allExpired
        ? "All selected media links have expired or were denied by TikTok. Please re-extract the video for fresh links."
        : "None of the selected files could be downloaded from TikTok's CDN. They may have expired or been removed.";
    const status = allRateLimited ? 429 : allExpired ? 410 : 502;
    return NextResponse.json({ ok: false, error }, { status });
  }

  if (failed.length > 0) {
    const reportLines = [
      "TikTok Sticker Downloader - Skipped Files Report",
      `Downloaded: ${succeededCount} of ${rows.length} selected items`,
      "",
      "The following items could not be included:",
      ...failed.map((f) => `- Comment ${f.commentId}: ${f.reason}`),
      "",
    ];
    zip.file("skipped-files.txt", reportLines.join("\n"));
  }

  const videoIds = new Set(rows.map((r) => r.videoId));
  const archiveVideoId = videoIds.size === 1 ? rows[0].videoId : "mixed";
  const archiveName = buildZipArchiveFilename(archiveVideoId, succeededCount);

  const zipBytes = await zip.generateAsync({
    type: "uint8array",
    compression: "STORE",
  });

  return new Response(Buffer.from(zipBytes), {
    status: 200,
    headers: {
      "Content-Type": "application/zip",
      "Content-Length": String(zipBytes.byteLength),
      "Content-Disposition": `attachment; filename="${archiveName}"`,
      "X-Content-Type-Options": "nosniff",
      "X-Download-Mode": "zip",
      "X-Download-Filename": archiveName,
      "X-Download-Succeeded": String(succeededCount),
      "X-Download-Failed": String(failed.length),
      "X-Download-Failed-Ids": failed.map((f) => f.id).join(","),
      "Cache-Control": "no-store",
    },
  });
}

export async function POST(request: Request) {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid request payload." },
      { status: 400 }
    );
  }

  if (
    typeof rawBody !== "object" ||
    rawBody === null ||
    !Array.isArray((rawBody as { stickerIds?: unknown }).stickerIds)
  ) {
    return NextResponse.json({ ok: false, error: "Invalid request payload." }, { status: 400 });
  }

  const stickerIds = (rawBody as { stickerIds: unknown[] }).stickerIds.filter(
    (id): id is string => typeof id === "string"
  );

  return handleDownloadRequest(stickerIds);
}

// Additive GET support for direct native browser downloads (e.g. /api/download?ids=uuid1,uuid2)
export async function GET(request: Request) {
  const url = new URL(request.url);
  const idsParam = url.searchParams.get("ids") ?? url.searchParams.get("stickerIds") ?? "";
  const stickerIds = idsParam
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return handleDownloadRequest(stickerIds);
}
