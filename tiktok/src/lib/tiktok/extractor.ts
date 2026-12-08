import { asc, eq } from "drizzle-orm";
import { db } from "@/db";
import {
  extractedStickers,
  extractionJobs,
  type NewExtractedStickerRow,
} from "@/db/schema";
import { serializeJob, serializeSticker } from "@/lib/serializers";
import type {
  ExtractedStickerDTO,
  ExtractionErrorCode,
  ExtractionJobDTO,
  ExtractionStatus,
  StickerMediaType,
} from "@/lib/types";
import {
  dedupeAllowedUrls,
  inferFormatFromUrl,
  mapWithConcurrency,
  probeMediaMetadata,
} from "./media";
import {
  parseUrlExpiresAt,
  resolveTikTokUrl,
  TIKTOK_USER_AGENT,
  TikTokUrlError,
} from "./url";

const PAGE_SIZE = 50;
const INITIAL_PAGES = 3;
const EXTRA_PAGES_IF_EMPTY = 2;
const MORE_BATCH_PAGES = 3;
const MAX_REPLY_THREADS_INITIAL = 6;
const MAX_REPLY_THREADS_MORE = 4;
const REPLY_PAGE_SIZE = 20;
const API_TIMEOUT_MS = 14_000;
const PAGE_DELAY_MS = 240;
const REPLY_DELAY_MS = 180;

export class ExtractionFailureError extends Error {
  public readonly code: ExtractionErrorCode;
  public readonly httpStatus: number;
  public readonly job?: ExtractionJobDTO;

  constructor(code: ExtractionErrorCode, message: string, job?: ExtractionJobDTO) {
    super(message);
    this.name = "ExtractionFailureError";
    this.code = code;
    this.httpStatus = mapErrorCodeToHttpStatus(code);
    this.job = job;
  }
}

export function mapErrorCodeToHttpStatus(code: ExtractionErrorCode): number {
  switch (code) {
    case "INVALID_URL":
    case "UNSUPPORTED_URL":
      return 400;
    case "PRIVATE_VIDEO":
    case "REGION_RESTRICTED":
    case "COMMENTS_DISABLED":
      return 403;
    case "VIDEO_NOT_FOUND":
      return 404;
    case "RATE_LIMITED":
      return 429;
    case "BLOCKED":
    case "COMMENTS_UNAVAILABLE":
    case "NETWORK_ERROR":
      return 502;
    case "INTERNAL_ERROR":
    default:
      return 500;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toStringOrNull(value: unknown): string | null {
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function toPositiveIntOrNull(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    return Math.round(value);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0 && n <= 2_147_483_647) return n;
  }
  return null;
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 0) {
    return Math.min(Math.round(value), 2_147_483_647);
  }
  if (typeof value === "string" && /^\d+$/.test(value)) {
    const n = Number(value);
    if (Number.isFinite(n) && n >= 0) return Math.min(n, 2_147_483_647);
  }
  return 0;
}

function extractUrlList(node: unknown): {
  urls: string[];
  uri: string | null;
  width: number | null;
  height: number | null;
} {
  if (!isRecord(node)) {
    return { urls: [], uri: null, width: null, height: null };
  }
  const rawList = Array.isArray(node.url_list) ? node.url_list : [];
  const urls = rawList.filter((u): u is string => typeof u === "string");
  return {
    urls: dedupeAllowedUrls(urls),
    uri: toStringOrNull(node.uri),
    width: toPositiveIntOrNull(node.width),
    height: toPositiveIntOrNull(node.height),
  };
}

function isExplicitBrowserSafeUrl(url: string): boolean {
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

function buildSmartPreviewOrder(cropUrls: string[], originUrls: string[]): string[] {
  const ordered: string[] = [];
  // 1. First crop URL (preserves WebP/PNG transparency or GIF animation when browser-safe)
  if (cropUrls[0]) ordered.push(cropUrls[0]);
  // 2. Explicit browser-safe crop URLs (e.g. .jpeg fallback when crop[0] is .heic)
  for (const u of cropUrls) {
    if (isExplicitBrowserSafeUrl(u)) ordered.push(u);
  }
  // 3. Remaining crop mirror URLs
  for (const u of cropUrls) ordered.push(u);
  // 4. Explicit browser-safe origin URLs (e.g. .jpeg fallback)
  for (const u of originUrls) {
    if (isExplicitBrowserSafeUrl(u)) ordered.push(u);
  }
  // 5. Remaining origin URLs
  for (const u of originUrls) ordered.push(u);
  return dedupeAllowedUrls(ordered);
}

interface CandidateSticker {
  videoId: string;
  commentId: string;
  mediaKey: string;
  mediaType: StickerMediaType;
  stickerId: string | null;
  originalUrl: string;
  originalFallbackUrls: string[];
  previewUrl: string;
  previewFallbackUrls: string[];
  mimeType: string | null;
  fileExtension: string | null;
  isAnimated: boolean;
  width: number | null;
  height: number | null;
  fileSizeBytes: number | null;
  authorUsername: string | null;
  commentSnippet: string | null;
  diggCount: number;
  isReply: boolean;
  urlExpiresAt: Date | null;
}

interface VideoMetadataResult {
  state: "ok" | "error" | "unknown";
  author: string | null;
  title: string | null;
  commentCount: number | null;
  commentsDisabled: boolean;
  errorCode?: ExtractionErrorCode;
  errorMessage?: string;
}

async function fetchVideoMetadata(canonicalUrl: string): Promise<VideoMetadataResult> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);

  try {
    const res = await fetch(canonicalUrl, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: {
        "User-Agent": TIKTOK_USER_AGENT,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
      },
    });

    if (res.status === 429) {
      clearTimeout(timer);
      void res.body?.cancel().catch(() => {});
      return {
        state: "error",
        author: null,
        title: null,
        commentCount: null,
        commentsDisabled: false,
        errorCode: "RATE_LIMITED",
        errorMessage:
          "TikTok temporarily rate-limited requests from this server. Please wait a minute and try again.",
      };
    }

    if (res.status === 404 || res.status === 410) {
      clearTimeout(timer);
      void res.body?.cancel().catch(() => {});
      return {
        state: "error",
        author: null,
        title: null,
        commentCount: null,
        commentsDisabled: false,
        errorCode: "VIDEO_NOT_FOUND",
        errorMessage: "This TikTok video was not found. It may have been deleted or removed.",
      };
    }

    if (!res.ok) {
      clearTimeout(timer);
      void res.body?.cancel().catch(() => {});
      return { state: "unknown", author: null, title: null, commentCount: null, commentsDisabled: false };
    }

    const html = await res.text();
    clearTimeout(timer);

    const scriptMatch = html.match(
      /<script[^>]+id="__UNIVERSAL_DATA_FOR_REHYDRATION__"[^>]*>([\s\S]*?)<\/script>/i
    );
    if (!scriptMatch || !scriptMatch[1]) {
      return { state: "unknown", author: null, title: null, commentCount: null, commentsDisabled: false };
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(scriptMatch[1]);
    } catch {
      return { state: "unknown", author: null, title: null, commentCount: null, commentsDisabled: false };
    }

    if (!isRecord(parsed) || !isRecord(parsed.__DEFAULT_SCOPE__)) {
      return { state: "unknown", author: null, title: null, commentCount: null, commentsDisabled: false };
    }

    const detail = parsed.__DEFAULT_SCOPE__["webapp.video-detail"];
    if (!isRecord(detail)) {
      return { state: "unknown", author: null, title: null, commentCount: null, commentsDisabled: false };
    }

    const statusCode = typeof detail.statusCode === "number" ? detail.statusCode : 0;
    const statusMsg = (toStringOrNull(detail.statusMsg) ?? "").toLowerCase();
    const itemInfo = isRecord(detail.itemInfo) ? detail.itemInfo : null;
    const itemStruct = itemInfo && isRecord(itemInfo.itemStruct) ? itemInfo.itemStruct : null;

    if (statusCode !== 0 && !itemStruct) {
      if (
        statusCode === 10204 ||
        statusMsg.includes("doesn't exist") ||
        statusMsg.includes("not found") ||
        statusMsg.includes("deleted")
      ) {
        return {
          state: "error",
          author: null,
          title: null,
          commentCount: null,
          commentsDisabled: false,
          errorCode: "VIDEO_NOT_FOUND",
          errorMessage:
            "This TikTok video does not exist or has been deleted. Check the URL and try again.",
        };
      }
      if (
        statusCode === 10216 ||
        statusCode === 10222 ||
        statusCode === 10203 ||
        statusCode === 10225 ||
        statusMsg.includes("private") ||
        statusMsg.includes("login")
      ) {
        return {
          state: "error",
          author: null,
          title: null,
          commentCount: null,
          commentsDisabled: false,
          errorCode: "PRIVATE_VIDEO",
          errorMessage:
            "This video is private or restricted by the creator. Only publicly accessible TikTok videos can be extracted.",
        };
      }
      if (
        statusCode === 10231 ||
        statusCode === 10221 ||
        statusCode === 10223 ||
        statusMsg.includes("region") ||
        statusMsg.includes("country") ||
        statusMsg.includes("unavailable")
      ) {
        return {
          state: "error",
          author: null,
          title: null,
          commentCount: null,
          commentsDisabled: false,
          errorCode: "REGION_RESTRICTED",
          errorMessage:
            "This TikTok video is currently unavailable or region-restricted and cannot be accessed publicly.",
        };
      }
      return {
        state: "error",
        author: null,
        title: null,
        commentCount: null,
        commentsDisabled: false,
        errorCode: "COMMENTS_UNAVAILABLE",
        errorMessage: `TikTok could not provide this video (status ${statusCode}${statusMsg ? `: ${statusMsg}` : ""}). It may be private, removed, or restricted.`,
      };
    }

    if (!itemStruct) {
      return { state: "unknown", author: null, title: null, commentCount: null, commentsDisabled: false };
    }

    const authorObj = isRecord(itemStruct.author) ? itemStruct.author : null;
    const isPrivateItem = itemStruct.privateItem === true;
    const isPrivateAccount = authorObj?.secret === true;

    if (isPrivateItem || isPrivateAccount) {
      return {
        state: "error",
        author: toStringOrNull(authorObj?.uniqueId),
        title: null,
        commentCount: null,
        commentsDisabled: false,
        errorCode: "PRIVATE_VIDEO",
        errorMessage:
          "This video belongs to a private account or has restricted visibility. Private content cannot be extracted.",
      };
    }

    const author = toStringOrNull(authorObj?.uniqueId);
    const rawDesc = toStringOrNull(itemStruct.desc);
    const title = rawDesc ? rawDesc.slice(0, 220) : null;

    const stats = isRecord(itemStruct.stats) ? itemStruct.stats : null;
    const statsV2 = isRecord(itemStruct.statsV2) ? itemStruct.statsV2 : null;
    const rawCommentCount = stats?.commentCount ?? statsV2?.commentCount;
    const commentCount =
      rawCommentCount !== undefined && rawCommentCount !== null
        ? toNonNegativeInt(rawCommentCount)
        : null;

    const commentSetting =
      typeof authorObj?.commentSetting === "number" ? authorObj.commentSetting : 0;
    const itemCommentStatus =
      typeof itemStruct.itemCommentStatus === "number" ? itemStruct.itemCommentStatus : 0;
    const commentsDisabled = commentSetting === 3 || itemCommentStatus === 3;

    return {
      state: "ok",
      author,
      title,
      commentCount,
      commentsDisabled,
    };
  } catch {
    clearTimeout(timer);
    return { state: "unknown", author: null, title: null, commentCount: null, commentsDisabled: false };
  }
}

interface CommentPageSuccess {
  ok: true;
  comments: Record<string, unknown>[];
  hasMore: boolean;
  nextCursor: number;
  total: number | null;
  commentsWasNullWithoutTotal: boolean;
}

interface CommentPageFailure {
  ok: false;
  code: ExtractionErrorCode;
  message: string;
}

async function fetchJsonEndpoint(url: string): Promise<
  | { ok: true; data: Record<string, unknown> }
  | CommentPageFailure
> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), API_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": TIKTOK_USER_AGENT,
          Accept: "application/json, text/plain, */*",
          "Accept-Language": "en-US,en;q=0.9",
          Referer: "https://www.tiktok.com/",
        },
      });

      if (response.status >= 300 && response.status < 400) {
        clearTimeout(timer);
        void response.body?.cancel().catch(() => {});
        const loc = (response.headers.get("location") ?? "").toLowerCase();
        if (loc.includes("/login")) {
          return {
            ok: false,
            code: "PRIVATE_VIDEO",
            message:
              "TikTok requires login to view comments for this video. Login-restricted content is not bypassed.",
          };
        }
        return {
          ok: false,
          code: "BLOCKED",
          message: "TikTok redirected the public comment request unexpectedly. Please try again later.",
        };
      }

      if (response.status === 429) {
        clearTimeout(timer);
        void response.body?.cancel().catch(() => {});
        return {
          ok: false,
          code: "RATE_LIMITED",
          message:
            "TikTok rate-limited comment requests. Please wait a minute before trying again.",
        };
      }

      if (response.status === 401) {
        clearTimeout(timer);
        void response.body?.cancel().catch(() => {});
        return {
          ok: false,
          code: "PRIVATE_VIDEO",
          message: "TikTok requires authentication to access these comments.",
        };
      }

      if (response.status === 403) {
        clearTimeout(timer);
        void response.body?.cancel().catch(() => {});
        return {
          ok: false,
          code: "BLOCKED",
          message:
            "TikTok blocked the public comment request (HTTP 403). This can happen due to temporary anti-bot checks or regional restrictions.",
        };
      }

      if (response.status === 404) {
        clearTimeout(timer);
        void response.body?.cancel().catch(() => {});
        return {
          ok: false,
          code: "VIDEO_NOT_FOUND",
          message: "The TikTok video or its comment feed was not found.",
        };
      }

      if (response.status >= 500) {
        clearTimeout(timer);
        void response.body?.cancel().catch(() => {});
        if (attempt === 0) {
          await sleep(450);
          continue;
        }
        return {
          ok: false,
          code: "NETWORK_ERROR",
          message: `TikTok returned a server error (HTTP ${response.status}). Please try again shortly.`,
        };
      }

      const rawText = await response.text();
      clearTimeout(timer);

      if (!rawText || !rawText.trim()) {
        if (attempt === 0) {
          await sleep(450);
          continue;
        }
        return {
          ok: false,
          code: "BLOCKED",
          message:
            "TikTok returned an empty response when requesting public comments. This usually indicates temporary rate limiting or request verification.",
        };
      }

      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        const lower = rawText.toLowerCase();
        if (lower.includes("captcha") || lower.includes("verify")) {
          return {
            ok: false,
            code: "BLOCKED",
            message:
              "TikTok requested an interactive verification check for this video's comments, so automated extraction cannot continue right now.",
          };
        }
        return {
          ok: false,
          code: "BLOCKED",
          message:
            "TikTok returned a non-JSON response instead of comment data. Please try again in a moment.",
        };
      }

      if (!isRecord(parsed)) {
        return {
          ok: false,
          code: "COMMENTS_UNAVAILABLE",
          message: "TikTok returned an unexpected comment response structure.",
        };
      }

      return { ok: true, data: parsed };
    } catch (err) {
      clearTimeout(timer);
      const isTimeout = err instanceof Error && err.name === "AbortError";
      if (attempt === 0 && !isTimeout) {
        await sleep(350);
        continue;
      }
      return {
        ok: false,
        code: "NETWORK_ERROR",
        message: isTimeout
          ? "Timed out waiting for TikTok's comment server. Please try again."
          : "Network error while communicating with TikTok. Please try again shortly.",
      };
    }
  }

  return {
    ok: false,
    code: "NETWORK_ERROR",
    message: "Could not reach TikTok's comment server.",
  };
}

async function fetchCommentPage(
  videoId: string,
  cursor: number,
  count = PAGE_SIZE
): Promise<CommentPageSuccess | CommentPageFailure> {
  const params = new URLSearchParams({
    aid: "1988",
    aweme_id: videoId,
    count: String(count),
    cursor: String(cursor),
  });
  const url = `https://www.tiktok.com/api/comment/list/?${params.toString()}`;
  const res = await fetchJsonEndpoint(url);
  if (!res.ok) return res;

  const data = res.data;
  const statusCode = typeof data.status_code === "number" ? data.status_code : 0;
  const statusMsg = toStringOrNull(data.status_msg) ?? "";

  if (statusCode !== 0) {
    const lower = statusMsg.toLowerCase();
    if (statusCode === 2483 || lower.includes("login") || lower.includes("private")) {
      return {
        ok: false,
        code: "PRIVATE_VIDEO",
        message: "Comments for this video are private or require a TikTok login.",
      };
    }
    if (statusCode === 10000 || lower.includes("rate") || lower.includes("limit") || lower.includes("too many")) {
      return {
        ok: false,
        code: "RATE_LIMITED",
        message: "TikTok rate-limited comment retrieval. Please wait and try again.",
      };
    }
    return {
      ok: false,
      code: "COMMENTS_UNAVAILABLE",
      message: `TikTok declined to return comments (code ${statusCode}${statusMsg ? `: ${statusMsg}` : ""}).`,
    };
  }

  const hasTotalField = typeof data.total === "number";
  const total = hasTotalField ? toNonNegativeInt(data.total) : null;
  const rawComments = data.comments;
  const commentsWasNullWithoutTotal =
    (rawComments === null || rawComments === undefined) &&
    !hasTotalField &&
    data.has_more === undefined;

  const comments = Array.isArray(rawComments)
    ? rawComments.filter((item): item is Record<string, unknown> => isRecord(item))
    : [];

  const hasMore = data.has_more === 1 || data.has_more === true;
  const nextCursor =
    typeof data.cursor === "number" && Number.isFinite(data.cursor)
      ? Math.max(0, Math.round(data.cursor))
      : cursor + count;

  return {
    ok: true,
    comments,
    hasMore,
    nextCursor,
    total,
    commentsWasNullWithoutTotal,
  };
}

async function fetchReplyPage(
  videoId: string,
  commentId: string,
  count = REPLY_PAGE_SIZE
): Promise<Record<string, unknown>[] | null> {
  const params = new URLSearchParams({
    aid: "1988",
    item_id: videoId,
    comment_id: commentId,
    count: String(count),
    cursor: "0",
  });
  const url = `https://www.tiktok.com/api/comment/list/reply/?${params.toString()}`;
  const res = await fetchJsonEndpoint(url);
  if (!res.ok) return null;

  const data = res.data;
  if (typeof data.status_code === "number" && data.status_code !== 0) {
    return null;
  }
  if (!Array.isArray(data.comments)) {
    return [];
  }
  return data.comments.filter((c): c is Record<string, unknown> => isRecord(c));
}

function extractStickerStructGroup(group: unknown): {
  high: ReturnType<typeof extractUrlList>;
  mid: ReturnType<typeof extractUrlList>;
  low: ReturnType<typeof extractUrlList>;
  direct: ReturnType<typeof extractUrlList>;
} {
  if (!isRecord(group)) {
    const empty = { urls: [], uri: null, width: null, height: null };
    return { high: empty, mid: empty, low: empty, direct: empty };
  }
  return {
    high: extractUrlList(group.high_resolution_url),
    mid: extractUrlList(group.mid_resolution_url),
    low: extractUrlList(group.low_resolution_url),
    direct: extractUrlList(group),
  };
}

function extractMediaFromComment(
  comment: Record<string, unknown>,
  videoId: string,
  isReply: boolean,
  seenKeys: Set<string>,
  out: CandidateSticker[],
  stats: { duplicatesSkipped: number; unsupportedSkipped: number; embeddedReplies: number }
): void {
  // Verify comment belongs to the requested video when aweme_id is present
  const commentVideoId = toStringOrNull(comment.aweme_id);
  if (commentVideoId && commentVideoId !== videoId) {
    return;
  }

  const commentId = toStringOrNull(comment.cid);
  if (!commentId) return;

  const user = isRecord(comment.user) ? comment.user : null;
  const authorUsername = toStringOrNull(user?.unique_id);
  const rawText = toStringOrNull(comment.text);
  const commentSnippet = rawText ? rawText.slice(0, 160) : null;
  const diggCount = toNonNegativeInt(comment.digg_count);

  let foundAnyInComment = false;
  let hadAttachmentField = false;

  // 1. Modern TikTok comment stickers (`cmt_sticker_struct`, content_type 17)
  if (isRecord(comment.cmt_sticker_struct)) {
    hadAttachmentField = true;
    const stk = comment.cmt_sticker_struct;
    const stickerId = toStringOrNull(stk.id);
    const anim = extractStickerStructGroup(stk.animated_url);
    const stat = extractStickerStructGroup(stk.static_url);

    const originalCandidates = dedupeAllowedUrls([
      ...anim.high.urls,
      ...anim.direct.urls,
      ...anim.mid.urls,
      ...anim.low.urls,
      ...stat.high.urls,
      ...stat.direct.urls,
      ...stat.mid.urls,
      ...stat.low.urls,
    ]);

    const previewCandidates = dedupeAllowedUrls([
      ...anim.low.urls,
      ...anim.mid.urls,
      ...anim.high.urls,
      ...anim.direct.urls,
      ...stat.low.urls,
      ...stat.mid.urls,
      ...stat.high.urls,
      ...stat.direct.urls,
    ]);

    if (originalCandidates.length > 0) {
      foundAnyInComment = true;
      const uri =
        anim.high.uri ||
        anim.mid.uri ||
        anim.low.uri ||
        stat.high.uri ||
        stat.mid.uri ||
        stat.low.uri ||
        anim.direct.uri ||
        stat.direct.uri;
      const mediaKey = uri
        ? `uri:${uri}`
        : stickerId
          ? `sticker:${stickerId}`
          : `cid:${commentId}:stk`;

      if (seenKeys.has(mediaKey)) {
        stats.duplicatesSkipped += 1;
      } else {
        seenKeys.add(mediaKey);
        const primaryOriginal = originalCandidates[0];
        const primaryPreview = previewCandidates[0] ?? primaryOriginal;
        const hint = inferFormatFromUrl(primaryOriginal);
        const hasAnimUrls =
          anim.high.urls.length > 0 ||
          anim.mid.urls.length > 0 ||
          anim.low.urls.length > 0 ||
          anim.direct.urls.length > 0;
        const isAnimated = hint.isAnimatedHint || (hasAnimUrls && anim.high.urls[0] !== stat.high.urls[0]);

        const width =
          anim.high.width ?? stat.high.width ?? anim.mid.width ?? stat.mid.width ?? anim.direct.width ?? null;
        const height =
          anim.high.height ?? stat.high.height ?? anim.mid.height ?? stat.mid.height ?? anim.direct.height ?? null;

        out.push({
          videoId,
          commentId,
          mediaKey,
          mediaType: isAnimated ? "animated_sticker" : "sticker",
          stickerId,
          originalUrl: primaryOriginal,
          originalFallbackUrls: originalCandidates.slice(1),
          previewUrl: primaryPreview,
          previewFallbackUrls: previewCandidates.slice(1),
          mimeType: hint.mimeType,
          fileExtension: hint.extension,
          isAnimated,
          width,
          height,
          fileSizeBytes: null,
          authorUsername,
          commentSnippet,
          diggCount,
          isReply,
          urlExpiresAt: parseUrlExpiresAt(primaryOriginal),
        });
      }
    } else {
      stats.unsupportedSkipped += 1;
    }
  }

  // 2. Legacy `sticker` object (fallback if older comment payloads include it)
  if (!isRecord(comment.cmt_sticker_struct) && isRecord(comment.sticker)) {
    hadAttachmentField = true;
    const stk = comment.sticker;
    const stickerId = toStringOrNull(stk.id);
    const anim = extractUrlList(stk.animate_url ?? stk.animated_url);
    const orig = extractUrlList(stk.origin_url);
    const stat = extractUrlList(stk.static_url);
    const direct = extractUrlList(stk);

    const originalCandidates = dedupeAllowedUrls([
      ...anim.urls,
      ...orig.urls,
      ...stat.urls,
      ...direct.urls,
    ]);
    if (originalCandidates.length > 0) {
      foundAnyInComment = true;
      const uri = anim.uri || orig.uri || stat.uri || direct.uri;
      const mediaKey = uri
        ? `uri:${uri}`
        : stickerId
          ? `sticker:${stickerId}`
          : `cid:${commentId}:legacy_stk`;

      if (seenKeys.has(mediaKey)) {
        stats.duplicatesSkipped += 1;
      } else {
        seenKeys.add(mediaKey);
        const primaryOriginal = originalCandidates[0];
        const hint = inferFormatFromUrl(primaryOriginal);
        const isAnimated = anim.urls.length > 0 || hint.isAnimatedHint;
        out.push({
          videoId,
          commentId,
          mediaKey,
          mediaType: isAnimated ? "animated_sticker" : "sticker",
          stickerId,
          originalUrl: primaryOriginal,
          originalFallbackUrls: originalCandidates.slice(1),
          previewUrl: primaryOriginal,
          previewFallbackUrls: originalCandidates.slice(1),
          mimeType: hint.mimeType,
          fileExtension: hint.extension,
          isAnimated,
          width: anim.width ?? orig.width ?? stat.width ?? toPositiveIntOrNull(stk.width),
          height: anim.height ?? orig.height ?? stat.height ?? toPositiveIntOrNull(stk.height),
          fileSizeBytes: null,
          authorUsername,
          commentSnippet,
          diggCount,
          isReply,
          urlExpiresAt: parseUrlExpiresAt(primaryOriginal),
        });
      }
    } else {
      stats.unsupportedSkipped += 1;
    }
  }

  // 3. Comment image/photo attachments (`image_list`, content_type 2 and 3)
  if (Array.isArray(comment.image_list) && comment.image_list.length > 0) {
    hadAttachmentField = true;
    comment.image_list.forEach((item, index) => {
      if (!isRecord(item)) return;
      const origin = extractUrlList(item.origin_url);
      const download = extractUrlList(item.download_url);
      const crop = extractUrlList(item.crop_url);
      const medium = extractUrlList(item.medium_url);

      const originalCandidates = dedupeAllowedUrls([
        ...origin.urls,
        ...download.urls,
        ...crop.urls,
        ...medium.urls,
      ]);
      const previewCandidates = buildSmartPreviewOrder(
        [...crop.urls, ...medium.urls],
        [...origin.urls, ...download.urls]
      );

      if (originalCandidates.length === 0) {
        stats.unsupportedSkipped += 1;
        return;
      }

      foundAnyInComment = true;
      const uri = origin.uri || download.uri || crop.uri || medium.uri;
      const mediaKey = uri ? `uri:${uri}` : `cid:${commentId}:img:${index}`;

      if (seenKeys.has(mediaKey)) {
        stats.duplicatesSkipped += 1;
        return;
      }
      seenKeys.add(mediaKey);

      const primaryOriginal = originalCandidates[0];
      const primaryPreview = previewCandidates[0] ?? primaryOriginal;
      const hint = inferFormatFromUrl(primaryOriginal);

      out.push({
        videoId,
        commentId,
        mediaKey,
        mediaType: "image",
        stickerId: null,
        originalUrl: primaryOriginal,
        originalFallbackUrls: originalCandidates.slice(1),
        previewUrl: primaryPreview,
        previewFallbackUrls: previewCandidates.slice(1),
        mimeType: hint.mimeType,
        fileExtension: hint.extension,
        isAnimated: hint.isAnimatedHint,
        width: origin.width ?? crop.width ?? null,
        height: origin.height ?? crop.height ?? null,
        fileSizeBytes: null,
        authorUsername,
        commentSnippet,
        diggCount,
        isReply,
        urlExpiresAt: parseUrlExpiresAt(primaryOriginal),
      });
    });
  }

  // 4. Detect other media-like content_types with no extractable image URLs
  const contentType = typeof comment.content_type === "number" ? comment.content_type : 1;
  if (!foundAnyInComment && !hadAttachmentField && contentType !== 1 && contentType !== 0) {
    stats.unsupportedSkipped += 1;
  }

  // 5. Embedded reply comments (if TikTok returns inline replies)
  if (!isReply && Array.isArray(comment.reply_comment) && comment.reply_comment.length > 0) {
    for (const reply of comment.reply_comment) {
      if (!isRecord(reply)) continue;
      stats.embeddedReplies += 1;
      extractMediaFromComment(reply, videoId, true, seenKeys, out, stats);
    }
  }
}

function inferVideoMetaFromComments(comments: Record<string, unknown>[]): {
  author: string | null;
  title: string | null;
} {
  for (const c of comments) {
    if (!isRecord(c.share_info)) continue;
    const title = toStringOrNull(c.share_info.title)?.slice(0, 220) ?? null;
    const shareUrl = toStringOrNull(c.share_info.url);
    let author: string | null = null;
    if (shareUrl) {
      const m = shareUrl.match(/tiktok\.com\/@([^/?#]+)/i);
      if (m) author = m[1];
    }
    if (author || title) {
      return { author, title };
    }
  }
  return { author: null, title: null };
}

async function enrichCandidatesWithMetadata(candidates: CandidateSticker[]): Promise<void> {
  if (candidates.length === 0) return;
  const toProbe = candidates.slice(0, 60);
  await mapWithConcurrency(toProbe, 8, async (item) => {
    const probed = await probeMediaMetadata(item.originalUrl);
    if (!probed) return;
    item.mimeType = probed.mimeType;
    item.fileExtension = probed.extension;
    if (probed.fileSizeBytes !== null) {
      item.fileSizeBytes = probed.fileSizeBytes;
    }
    if (probed.isAnimated) {
      item.isAnimated = true;
      if (item.mediaType === "sticker") {
        item.mediaType = "animated_sticker";
      }
    }
  });
}

function buildWarningMessage(params: {
  partialReason: string | null;
  unsupportedSkipped: number;
  replyRateLimited: boolean;
}): string | null {
  const parts: string[] = [];
  if (params.partialReason) {
    parts.push(params.partialReason);
  }
  if (params.replyRateLimited) {
    parts.push("Some reply threads were skipped due to TikTok rate limiting.");
  }
  if (params.unsupportedSkipped > 0) {
    parts.push(
      `${params.unsupportedSkipped} comment attachment${params.unsupportedSkipped === 1 ? " was" : "s were"} skipped because the format is unsupported or no public image URL was exposed.`
    );
  }
  return parts.length > 0 ? parts.join(" ") : null;
}

export async function extractStickersFromUrl(
  rawUrl: string,
  options?: { includeReplies?: boolean }
): Promise<{ job: ExtractionJobDTO; stickers: ExtractedStickerDTO[] }> {
  const includeReplies = options?.includeReplies ?? true;

  let resolved;
  try {
    resolved = await resolveTikTokUrl(rawUrl);
  } catch (err) {
    if (err instanceof TikTokUrlError) {
      throw new ExtractionFailureError(err.code, err.message);
    }
    throw new ExtractionFailureError("INVALID_URL", "Could not parse the provided TikTok URL.");
  }

  // Step 1: Check public video page metadata to accurately identify missing/private/disabled videos
  const meta = await fetchVideoMetadata(resolved.canonicalUrl);
  if (meta.state === "error" && meta.errorCode && meta.errorMessage) {
    const [failedRow] = await db
      .insert(extractionJobs)
      .values({
        inputUrl: resolved.inputUrl,
        canonicalUrl: resolved.canonicalUrl,
        videoId: resolved.videoId,
        videoAuthor: meta.author ?? resolved.authorFromUrl,
        status: "failed",
        errorCode: meta.errorCode,
        errorMessage: meta.errorMessage,
        includeReplies,
      })
      .returning();

    throw new ExtractionFailureError(
      meta.errorCode,
      meta.errorMessage,
      failedRow ? serializeJob(failedRow) : undefined
    );
  }

  // Update canonical URL if metadata revealed real author
  const videoAuthor = meta.author ?? resolved.authorFromUrl;
  let videoTitle = meta.title;
  const canonicalUrl =
    meta.author && /^[A-Za-z0-9._-]{1,64}$/.test(meta.author)
      ? `https://www.tiktok.com/@${meta.author}/${resolved.postKind}/${resolved.videoId}`
      : resolved.canonicalUrl;

  // Step 2: Fetch public top-level comments with polite pagination
  const seenKeys = new Set<string>();
  const candidates: CandidateSticker[] = [];
  const replyTargets: Array<{ cid: string; total: number }> = [];
  const stats = { duplicatesSkipped: 0, unsupportedSkipped: 0, embeddedReplies: 0 };

  let cursor = 0;
  let hasMore = false;
  let commentsScanned = 0;
  let totalCommentsReported: number | null = meta.commentCount;
  let partialReason: string | null = null;
  let resolvedAuthor = videoAuthor;

  let maxPages = INITIAL_PAGES;
  let pagesFetched = 0;

  while (pagesFetched < maxPages) {
    if (pagesFetched > 0) {
      await sleep(PAGE_DELAY_MS);
    }

    const page = await fetchCommentPage(resolved.videoId, cursor, PAGE_SIZE);

    if (!page.ok) {
      if (pagesFetched === 0) {
        const [failedRow] = await db
          .insert(extractionJobs)
          .values({
            inputUrl: resolved.inputUrl,
            canonicalUrl,
            videoId: resolved.videoId,
            videoAuthor: resolvedAuthor,
            videoTitle,
            status: "failed",
            errorCode: page.code,
            errorMessage: page.message,
            totalCommentsReported,
            includeReplies,
          })
          .returning();

        throw new ExtractionFailureError(
          page.code,
          page.message,
          failedRow ? serializeJob(failedRow) : undefined
        );
      }

      partialReason = `Stopped scanning early after ${commentsScanned} comments: ${page.message}`;
      break;
    }

    // Handle invalid/deleted/private video when HTML check returned "unknown"
    if (pagesFetched === 0 && page.commentsWasNullWithoutTotal && meta.state !== "ok") {
      const msg =
        "This TikTok video or its comments could not be accessed publicly. The video may be deleted, private, region-restricted, or have comments turned off.";
      const [failedRow] = await db
        .insert(extractionJobs)
        .values({
          inputUrl: resolved.inputUrl,
          canonicalUrl,
          videoId: resolved.videoId,
          videoAuthor: resolvedAuthor,
          videoTitle,
          status: "failed",
          errorCode: "COMMENTS_UNAVAILABLE",
          errorMessage: msg,
          includeReplies,
        })
        .returning();

      throw new ExtractionFailureError(
        "COMMENTS_UNAVAILABLE",
        msg,
        failedRow ? serializeJob(failedRow) : undefined
      );
    }

    // Handle explicitly disabled comments
    if (
      pagesFetched === 0 &&
      meta.commentsDisabled &&
      page.comments.length === 0
    ) {
      const msg = "Comments are turned off for this video, so no comment stickers are available.";
      const [failedRow] = await db
        .insert(extractionJobs)
        .values({
          inputUrl: resolved.inputUrl,
          canonicalUrl,
          videoId: resolved.videoId,
          videoAuthor: resolvedAuthor,
          videoTitle,
          status: "failed",
          errorCode: "COMMENTS_DISABLED",
          errorMessage: msg,
          totalCommentsReported: 0,
          includeReplies,
        })
        .returning();

      throw new ExtractionFailureError(
        "COMMENTS_DISABLED",
        msg,
        failedRow ? serializeJob(failedRow) : undefined
      );
    }

    if (page.total !== null) {
      totalCommentsReported = page.total;
    }

    if ((!resolvedAuthor || !videoTitle) && page.comments.length > 0) {
      const inferred = inferVideoMetaFromComments(page.comments);
      if (!resolvedAuthor && inferred.author) resolvedAuthor = inferred.author;
      if (!videoTitle && inferred.title) videoTitle = inferred.title;
    }

    commentsScanned += page.comments.length;

    for (const comment of page.comments) {
      extractMediaFromComment(comment, resolved.videoId, false, seenKeys, candidates, stats);
      const replyTotal = toNonNegativeInt(comment.reply_comment_total);
      const cid = toStringOrNull(comment.cid);
      if (includeReplies && cid && replyTotal > 0) {
        replyTargets.push({ cid, total: replyTotal });
      }
    }

    pagesFetched += 1;
    const prevCursor = cursor;
    cursor = page.nextCursor;
    hasMore = page.hasMore && cursor > prevCursor;

    if (!hasMore || (page.comments.length === 0 && cursor <= prevCursor)) {
      hasMore = false;
      break;
    }

    // If first batch found nothing yet and more comments exist, scan a couple more pages automatically
    if (
      pagesFetched === INITIAL_PAGES &&
      candidates.length === 0 &&
      hasMore &&
      maxPages === INITIAL_PAGES
    ) {
      maxPages = INITIAL_PAGES + EXTRA_PAGES_IF_EMPTY;
    }
  }

  // Step 3: Optionally scan top reply threads for stickers/images
  let repliesScanned = stats.embeddedReplies;
  let replyRateLimited = false;
  if (includeReplies && !partialReason && replyTargets.length > 0) {
    replyTargets.sort((a, b) => b.total - a.total);
    const selectedThreads = replyTargets.slice(0, MAX_REPLY_THREADS_INITIAL);

    for (let i = 0; i < selectedThreads.length; i++) {
      await sleep(REPLY_DELAY_MS);
      const replies = await fetchReplyPage(resolved.videoId, selectedThreads[i].cid, REPLY_PAGE_SIZE);
      if (replies === null) {
        replyRateLimited = true;
        break;
      }
      repliesScanned += replies.length;
      for (const reply of replies) {
        extractMediaFromComment(reply, resolved.videoId, true, seenKeys, candidates, stats);
      }
    }
  }

  // Step 4: Probe real format/byte-size metadata for discovered items (best-effort, fast parallel)
  await enrichCandidatesWithMetadata(candidates);

  // Step 5: Persist extraction job & discovered stickers in PostgreSQL
  const status: ExtractionStatus =
    partialReason !== null
      ? "partial"
      : candidates.length === 0
        ? "empty"
        : "completed";

  const warningMessage = buildWarningMessage({
    partialReason,
    unsupportedSkipped: stats.unsupportedSkipped,
    replyRateLimited,
  });

  const [jobRow] = await db
    .insert(extractionJobs)
    .values({
      inputUrl: resolved.inputUrl,
      canonicalUrl,
      videoId: resolved.videoId,
      videoAuthor: resolvedAuthor,
      videoTitle,
      status,
      warningMessage,
      commentsScanned,
      repliesScanned,
      totalCommentsReported,
      stickersFound: candidates.length,
      duplicatesSkipped: stats.duplicatesSkipped,
      unsupportedSkipped: stats.unsupportedSkipped,
      nextCursor: hasMore ? cursor : null,
      hasMore,
      includeReplies,
    })
    .returning();

  let insertedStickers: ExtractedStickerDTO[] = [];
  if (candidates.length > 0 && jobRow) {
    const rowsToInsert: NewExtractedStickerRow[] = candidates.map((c, index) => ({
      jobId: jobRow.id,
      videoId: c.videoId,
      commentId: c.commentId,
      mediaKey: c.mediaKey,
      mediaType: c.mediaType,
      stickerId: c.stickerId,
      originalUrl: c.originalUrl,
      originalFallbackUrls: c.originalFallbackUrls,
      previewUrl: c.previewUrl,
      previewFallbackUrls: c.previewFallbackUrls,
      mimeType: c.mimeType,
      fileExtension: c.fileExtension,
      isAnimated: c.isAnimated,
      width: c.width,
      height: c.height,
      fileSizeBytes: c.fileSizeBytes,
      authorUsername: c.authorUsername,
      commentSnippet: c.commentSnippet,
      diggCount: c.diggCount,
      isReply: c.isReply,
      urlExpiresAt: c.urlExpiresAt,
      sortOrder: index,
    }));

    await db.insert(extractedStickers).values(rowsToInsert).onConflictDoNothing();

    const stored = await db
      .select()
      .from(extractedStickers)
      .where(eq(extractedStickers.jobId, jobRow.id))
      .orderBy(asc(extractedStickers.sortOrder));

    insertedStickers = stored.map(serializeSticker);
  }

  return {
    job: serializeJob(jobRow, insertedStickers),
    stickers: insertedStickers,
  };
}

export async function extractMoreStickersForJob(jobId: string): Promise<{
  job: ExtractionJobDTO;
  stickers: ExtractedStickerDTO[];
  newCount: number;
}> {
  const [existingJob] = await db
    .select()
    .from(extractionJobs)
    .where(eq(extractionJobs.id, jobId))
    .limit(1);

  if (!existingJob) {
    throw new ExtractionFailureError("VIDEO_NOT_FOUND", "Extraction session not found.");
  }

  const existingStickers = await db
    .select()
    .from(extractedStickers)
    .where(eq(extractedStickers.jobId, jobId))
    .orderBy(asc(extractedStickers.sortOrder));

  if (!existingJob.videoId || !existingJob.hasMore || existingJob.nextCursor === null) {
    const serialized = existingStickers.map(serializeSticker);
    return {
      job: serializeJob(existingJob, serialized),
      stickers: serialized,
      newCount: 0,
    };
  }

  const seenKeys = new Set<string>(existingStickers.map((s) => s.mediaKey));
  const candidates: CandidateSticker[] = [];
  const replyTargets: Array<{ cid: string; total: number }> = [];
  const stats = { duplicatesSkipped: 0, unsupportedSkipped: 0, embeddedReplies: 0 };

  let cursor: number = existingJob.nextCursor;
  let hasMore: boolean = existingJob.hasMore;
  let addedComments = 0;
  let totalCommentsReported = existingJob.totalCommentsReported;
  let partialReason: string | null = null;

  for (let i = 0; i < MORE_BATCH_PAGES; i++) {
    if (i > 0) await sleep(PAGE_DELAY_MS);

    const page = await fetchCommentPage(existingJob.videoId, cursor, PAGE_SIZE);
    if (!page.ok) {
      if (i === 0) {
        throw new ExtractionFailureError(page.code, page.message);
      }
      partialReason = `Stopped scanning early: ${page.message}`;
      break;
    }

    if (page.total !== null) {
      totalCommentsReported = page.total;
    }

    addedComments += page.comments.length;

    for (const comment of page.comments) {
      extractMediaFromComment(comment, existingJob.videoId, false, seenKeys, candidates, stats);
      const replyTotal = toNonNegativeInt(comment.reply_comment_total);
      const cid = toStringOrNull(comment.cid);
      if (existingJob.includeReplies && cid && replyTotal > 0) {
        replyTargets.push({ cid, total: replyTotal });
      }
    }

    const prevCursor = cursor;
    cursor = page.nextCursor;
    hasMore = page.hasMore && cursor > prevCursor;
    if (!hasMore || (page.comments.length === 0 && cursor <= prevCursor)) {
      hasMore = false;
      break;
    }
  }

  let addedReplies = stats.embeddedReplies;
  let replyRateLimited = false;
  if (existingJob.includeReplies && !partialReason && replyTargets.length > 0) {
    replyTargets.sort((a, b) => b.total - a.total);
    for (const thread of replyTargets.slice(0, MAX_REPLY_THREADS_MORE)) {
      await sleep(REPLY_DELAY_MS);
      const replies = await fetchReplyPage(existingJob.videoId, thread.cid, REPLY_PAGE_SIZE);
      if (replies === null) {
        replyRateLimited = true;
        break;
      }
      addedReplies += replies.length;
      for (const reply of replies) {
        extractMediaFromComment(reply, existingJob.videoId, true, seenKeys, candidates, stats);
      }
    }
  }

  await enrichCandidatesWithMetadata(candidates);

  const baseOrder = existingStickers.length;
  if (candidates.length > 0) {
    const rowsToInsert: NewExtractedStickerRow[] = candidates.map((c, idx) => ({
      jobId: existingJob.id,
      videoId: c.videoId,
      commentId: c.commentId,
      mediaKey: c.mediaKey,
      mediaType: c.mediaType,
      stickerId: c.stickerId,
      originalUrl: c.originalUrl,
      originalFallbackUrls: c.originalFallbackUrls,
      previewUrl: c.previewUrl,
      previewFallbackUrls: c.previewFallbackUrls,
      mimeType: c.mimeType,
      fileExtension: c.fileExtension,
      isAnimated: c.isAnimated,
      width: c.width,
      height: c.height,
      fileSizeBytes: c.fileSizeBytes,
      authorUsername: c.authorUsername,
      commentSnippet: c.commentSnippet,
      diggCount: c.diggCount,
      isReply: c.isReply,
      urlExpiresAt: c.urlExpiresAt,
      sortOrder: baseOrder + idx,
    }));

    await db.insert(extractedStickers).values(rowsToInsert).onConflictDoNothing();
  }

  const allStickers = await db
    .select()
    .from(extractedStickers)
    .where(eq(extractedStickers.jobId, existingJob.id))
    .orderBy(asc(extractedStickers.sortOrder));

  const newCount = Math.max(0, allStickers.length - existingStickers.length);
  const totalUnsupported = existingJob.unsupportedSkipped + stats.unsupportedSkipped;
  const totalDuplicates = existingJob.duplicatesSkipped + stats.duplicatesSkipped;
  const newStatus: ExtractionStatus =
    partialReason !== null
      ? "partial"
      : allStickers.length === 0
        ? "empty"
        : "completed";

  const warningMessage = buildWarningMessage({
    partialReason,
    unsupportedSkipped: totalUnsupported,
    replyRateLimited,
  });

  const [updatedJob] = await db
    .update(extractionJobs)
    .set({
      status: newStatus,
      warningMessage,
      commentsScanned: existingJob.commentsScanned + addedComments,
      repliesScanned: existingJob.repliesScanned + addedReplies,
      totalCommentsReported,
      stickersFound: allStickers.length,
      duplicatesSkipped: totalDuplicates,
      unsupportedSkipped: totalUnsupported,
      nextCursor: hasMore ? cursor : null,
      hasMore,
      updatedAt: new Date(),
    })
    .where(eq(extractionJobs.id, existingJob.id))
    .returning();

  const serializedStickers = allStickers.map(serializeSticker);
  return {
    job: serializeJob(updatedJob, serializedStickers),
    stickers: serializedStickers,
    newCount,
  };
}
