import type { ExtractedStickerRow, ExtractionJobRow } from "@/db/schema";
import type {
  ExtractedStickerDTO,
  ExtractionErrorCode,
  ExtractionJobDTO,
  ExtractionStatus,
  RecentJobDTO,
  StickerMediaType,
} from "@/lib/types";

function getFormatLabel(row: ExtractedStickerRow): string {
  const ext = row.fileExtension?.toLowerCase();
  if (ext === "jpg" || ext === "jpeg") return "JPEG";
  if (ext === "webp") return "WEBP";
  if (ext === "png") return row.isAnimated ? "APNG" : "PNG";
  if (ext === "gif") return "GIF";
  if (ext === "heic") return "HEIC";
  if (ext === "heif") return "HEIF";
  if (ext === "avif") return "AVIF";
  if (ext === "bmp") return "BMP";
  return "IMAGE";
}

export function serializeSticker(row: ExtractedStickerRow): ExtractedStickerDTO {
  const now = Date.now();
  const isExpired = row.urlExpiresAt ? row.urlExpiresAt.getTime() <= now : false;

  return {
    id: row.id,
    jobId: row.jobId,
    videoId: row.videoId,
    commentId: row.commentId,
    mediaType: row.mediaType as StickerMediaType,
    stickerId: row.stickerId,
    previewEndpoint: `/api/media/${row.id}/preview`,
    fullPreviewEndpoint: `/api/media/${row.id}/preview?full=1`,
    downloadEndpoint: `/api/media/${row.id}/download`,
    mimeType: row.mimeType,
    fileExtension: row.fileExtension,
    formatLabel: getFormatLabel(row),
    isAnimated: row.isAnimated,
    width: row.width && row.width > 0 ? row.width : null,
    height: row.height && row.height > 0 ? row.height : null,
    fileSizeBytes: row.fileSizeBytes,
    authorUsername: row.authorUsername,
    commentSnippet: row.commentSnippet,
    diggCount: row.diggCount,
    isReply: row.isReply,
    isExpired,
    sortOrder: row.sortOrder,
  };
}

export function serializeJob(
  row: ExtractionJobRow,
  stickers: ExtractedStickerDTO[] = []
): ExtractionJobDTO {
  const hasExpiredUrls = stickers.some((s) => s.isExpired);
  return {
    id: row.id,
    inputUrl: row.inputUrl,
    canonicalUrl: row.canonicalUrl,
    videoId: row.videoId,
    videoAuthor: row.videoAuthor,
    videoTitle: row.videoTitle,
    status: row.status as ExtractionStatus,
    errorCode: (row.errorCode as ExtractionErrorCode | null) ?? null,
    errorMessage: row.errorMessage,
    warningMessage: row.warningMessage,
    commentsScanned: row.commentsScanned,
    repliesScanned: row.repliesScanned,
    totalCommentsReported: row.totalCommentsReported,
    stickersFound: row.stickersFound,
    duplicatesSkipped: row.duplicatesSkipped,
    unsupportedSkipped: row.unsupportedSkipped,
    nextCursor: row.nextCursor,
    hasMore: row.hasMore,
    includeReplies: row.includeReplies,
    hasExpiredUrls,
    createdAt: row.createdAt.toISOString(),
  };
}

export function serializeRecentJob(row: ExtractionJobRow): RecentJobDTO {
  return {
    id: row.id,
    videoId: row.videoId,
    videoAuthor: row.videoAuthor,
    inputUrl: row.canonicalUrl ?? row.inputUrl,
    stickersFound: row.stickersFound,
    createdAt: row.createdAt.toISOString(),
  };
}
