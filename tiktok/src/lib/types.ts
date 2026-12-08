export type ExtractionStatus = "completed" | "partial" | "empty" | "failed";

export type ExtractionErrorCode =
  | "INVALID_URL"
  | "UNSUPPORTED_URL"
  | "VIDEO_NOT_FOUND"
  | "PRIVATE_VIDEO"
  | "REGION_RESTRICTED"
  | "COMMENTS_DISABLED"
  | "COMMENTS_UNAVAILABLE"
  | "RATE_LIMITED"
  | "BLOCKED"
  | "NETWORK_ERROR"
  | "INTERNAL_ERROR";

export type StickerMediaType = "sticker" | "animated_sticker" | "image";

export interface ExtractionJobDTO {
  id: string;
  inputUrl: string;
  canonicalUrl: string | null;
  videoId: string | null;
  videoAuthor: string | null;
  videoTitle: string | null;
  status: ExtractionStatus;
  errorCode: ExtractionErrorCode | null;
  errorMessage: string | null;
  warningMessage: string | null;
  commentsScanned: number;
  repliesScanned: number;
  totalCommentsReported: number | null;
  stickersFound: number;
  duplicatesSkipped: number;
  unsupportedSkipped: number;
  nextCursor: number | null;
  hasMore: boolean;
  includeReplies: boolean;
  hasExpiredUrls: boolean;
  createdAt: string;
}

export interface ExtractedStickerDTO {
  id: string;
  jobId: string;
  videoId: string;
  commentId: string;
  mediaType: StickerMediaType;
  stickerId: string | null;
  previewEndpoint: string;
  fullPreviewEndpoint: string;
  downloadEndpoint: string;
  mimeType: string | null;
  fileExtension: string | null;
  formatLabel: string;
  isAnimated: boolean;
  width: number | null;
  height: number | null;
  fileSizeBytes: number | null;
  authorUsername: string | null;
  commentSnippet: string | null;
  diggCount: number;
  isReply: boolean;
  isExpired: boolean;
  sortOrder: number;
}

export interface RecentJobDTO {
  id: string;
  videoId: string | null;
  videoAuthor: string | null;
  inputUrl: string;
  stickersFound: number;
  createdAt: string;
}

export interface ExtractSuccessResponse {
  ok: true;
  job: ExtractionJobDTO;
  stickers: ExtractedStickerDTO[];
  newCount?: number;
}

export interface ExtractErrorResponse {
  ok: false;
  errorCode: ExtractionErrorCode;
  error: string;
  job?: ExtractionJobDTO;
}
