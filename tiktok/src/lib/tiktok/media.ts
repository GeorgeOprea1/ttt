import { isAllowedTikTokCdnUrl, TIKTOK_USER_AGENT } from "./url";

export const MAX_SINGLE_MEDIA_BYTES = 25 * 1024 * 1024; // 25 MB per image/sticker
export const MAX_TOTAL_ZIP_BYTES = 150 * 1024 * 1024; // 150 MB total ZIP budget
const MEDIA_FETCH_TIMEOUT_MS = 15_000;
const PROBE_TIMEOUT_MS = 3_500;

export interface DetectedImageFormat {
  mimeType: string;
  extension: string;
  isAnimated: boolean;
  browserSafe: boolean;
}

export interface FetchedMediaResult {
  bytes: Uint8Array;
  format: DetectedImageFormat;
  sourceUrl: string;
  /** If a non-browser-safe format (like HEIC) was skipped while fetching a preview, expose it here. */
  skippedOriginalFormat?: DetectedImageFormat;
}

export interface ProbedMediaMetadata {
  mimeType: string;
  extension: string;
  isAnimated: boolean;
  fileSizeBytes: number | null;
}

export type MediaFetchFailureReason =
  | "EXPIRED_OR_FORBIDDEN"
  | "NOT_FOUND"
  | "RATE_LIMITED"
  | "UNSUPPORTED_FORMAT"
  | "TOO_LARGE"
  | "NETWORK_ERROR";

export class MediaFetchError extends Error {
  public readonly reason: MediaFetchFailureReason;
  public readonly statusCode?: number;

  constructor(reason: MediaFetchFailureReason, message: string, statusCode?: number) {
    super(message);
    this.name = "MediaFetchError";
    this.reason = reason;
    this.statusCode = statusCode;
  }
}

function readAscii(bytes: Uint8Array, start: number, length: number): string {
  if (bytes.length < start + length) return "";
  let out = "";
  for (let i = start; i < start + length; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function containsAscii(bytes: Uint8Array, needle: string, maxOffset = 4096): boolean {
  const limit = Math.min(bytes.length, maxOffset) - needle.length;
  if (limit < 0) return false;
  for (let i = 0; i <= limit; i++) {
    let match = true;
    for (let j = 0; j < needle.length; j++) {
      if (bytes[i + j] !== needle.charCodeAt(j)) {
        match = false;
        break;
      }
    }
    if (match) return true;
  }
  return false;
}

/**
 * Inspect actual binary magic bytes to determine the true raster image format.
 * Intentionally excludes SVG/HTML/XML and video containers for safety and fidelity.
 */
export function detectImageFormat(bytes: Uint8Array): DetectedImageFormat | null {
  if (bytes.length < 12) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    // Check for APNG animation control chunk (acTL) before first IDAT
    let isAnimated = false;
    let offset = 8;
    const scanEnd = Math.min(bytes.length, 4096);
    while (offset + 8 <= scanEnd) {
      const chunkLen =
        ((bytes[offset] << 24) |
          (bytes[offset + 1] << 16) |
          (bytes[offset + 2] << 8) |
          bytes[offset + 3]) >>>
        0;
      const chunkType = readAscii(bytes, offset + 4, 4);
      if (chunkType === "acTL") {
        isAnimated = true;
        break;
      }
      if (chunkType === "IDAT") {
        break;
      }
      if (chunkLen > scanEnd) break;
      offset += 12 + chunkLen;
    }
    return {
      mimeType: "image/png",
      extension: "png",
      isAnimated,
      browserSafe: true,
    };
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return {
      mimeType: "image/jpeg",
      extension: "jpg",
      isAnimated: false,
      browserSafe: true,
    };
  }

  // GIF: GIF87a or GIF89a
  const gifSig = readAscii(bytes, 0, 6);
  if (gifSig === "GIF87a" || gifSig === "GIF89a") {
    const isAnimated =
      gifSig === "GIF89a" &&
      (containsAscii(bytes, "NETSCAPE2.0", 2048) || containsAscii(bytes, "ANIMEXTS1.0", 2048));
    return {
      mimeType: "image/gif",
      extension: "gif",
      isAnimated,
      browserSafe: true,
    };
  }

  // WebP: RIFF....WEBP
  if (readAscii(bytes, 0, 4) === "RIFF" && readAscii(bytes, 8, 4) === "WEBP") {
    let isAnimated = false;
    if (bytes.length >= 21 && readAscii(bytes, 12, 4) === "VP8X") {
      // Bit 1 (0x02) of VP8X flags byte indicates animated WebP
      isAnimated = (bytes[20] & 0x02) !== 0;
    }
    if (!isAnimated && containsAscii(bytes, "ANIM", 128)) {
      isAnimated = true;
    }
    return {
      mimeType: "image/webp",
      extension: "webp",
      isAnimated,
      browserSafe: true,
    };
  }

  // ISO BMFF (AVIF / HEIC / HEIF): ....ftyp<brand>
  if (readAscii(bytes, 4, 4) === "ftyp") {
    const majorBrand = readAscii(bytes, 8, 4).toLowerCase();
    const boxSize = Math.min(
      bytes.length,
      64,
      (((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0) || 32
    );
    const brands: string[] = [majorBrand];
    for (let i = 16; i + 4 <= boxSize; i += 4) {
      brands.push(readAscii(bytes, i, 4).toLowerCase());
    }

    if (brands.includes("avis")) {
      return { mimeType: "image/avif", extension: "avif", isAnimated: true, browserSafe: true };
    }
    if (brands.includes("avif")) {
      return { mimeType: "image/avif", extension: "avif", isAnimated: false, browserSafe: true };
    }
    if (
      brands.some((b) =>
        ["heic", "heix", "hevc", "hevx", "heim", "heis", "hevm", "hevs"].includes(b)
      )
    ) {
      return {
        mimeType: "image/heic",
        extension: "heic",
        isAnimated: brands.includes("hevc") || brands.includes("hevx"),
        browserSafe: false,
      };
    }
    if (brands.some((b) => b === "mif1" || b === "msf1")) {
      return {
        mimeType: "image/heif",
        extension: "heif",
        isAnimated: brands.includes("msf1"),
        browserSafe: false,
      };
    }
    return null;
  }

  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d && bytes.length >= 14) {
    return {
      mimeType: "image/bmp",
      extension: "bmp",
      isAnimated: false,
      browserSafe: true,
    };
  }

  return null;
}

export function formatFromContentType(contentType: string | null): DetectedImageFormat | null {
  if (!contentType) return null;
  const mime = contentType.split(";")[0]?.trim().toLowerCase();
  switch (mime) {
    case "image/webp":
    case "image/awebp":
      return { mimeType: "image/webp", extension: "webp", isAnimated: false, browserSafe: true };
    case "image/png":
    case "image/apng":
      return {
        mimeType: "image/png",
        extension: "png",
        isAnimated: mime === "image/apng",
        browserSafe: true,
      };
    case "image/jpeg":
    case "image/jpg":
      return { mimeType: "image/jpeg", extension: "jpg", isAnimated: false, browserSafe: true };
    case "image/gif":
      return { mimeType: "image/gif", extension: "gif", isAnimated: true, browserSafe: true };
    case "image/heic":
    case "image/heic-sequence":
      return {
        mimeType: "image/heic",
        extension: "heic",
        isAnimated: mime === "image/heic-sequence",
        browserSafe: false,
      };
    case "image/heif":
    case "image/heif-sequence":
      return {
        mimeType: "image/heif",
        extension: "heif",
        isAnimated: mime === "image/heif-sequence",
        browserSafe: false,
      };
    case "image/avif":
      return { mimeType: "image/avif", extension: "avif", isAnimated: false, browserSafe: true };
    case "image/bmp":
      return { mimeType: "image/bmp", extension: "bmp", isAnimated: false, browserSafe: true };
    default:
      return null;
  }
}

export function inferFormatFromUrl(rawUrl: string): {
  mimeType: string | null;
  extension: string | null;
  isAnimatedHint: boolean;
} {
  try {
    const path = new URL(rawUrl).pathname.toLowerCase();
    if (path.endsWith(".awebp")) {
      return { mimeType: "image/webp", extension: "webp", isAnimatedHint: true };
    }
    if (path.endsWith(".webp")) {
      return { mimeType: "image/webp", extension: "webp", isAnimatedHint: false };
    }
    if (path.endsWith(".gif")) {
      return { mimeType: "image/gif", extension: "gif", isAnimatedHint: true };
    }
    if (path.endsWith(".png")) {
      return { mimeType: "image/png", extension: "png", isAnimatedHint: false };
    }
    if (path.endsWith(".apng")) {
      return { mimeType: "image/png", extension: "png", isAnimatedHint: true };
    }
    if (path.endsWith(".jpg") || path.endsWith(".jpeg")) {
      return { mimeType: "image/jpeg", extension: "jpg", isAnimatedHint: false };
    }
    if (path.endsWith(".heic")) {
      return { mimeType: "image/heic", extension: "heic", isAnimatedHint: false };
    }
    if (path.endsWith(".heif")) {
      return { mimeType: "image/heif", extension: "heif", isAnimatedHint: false };
    }
    if (path.endsWith(".avif")) {
      return { mimeType: "image/avif", extension: "avif", isAnimatedHint: false };
    }
  } catch {
    // Ignore parse failure
  }
  return { mimeType: null, extension: null, isAnimatedHint: false };
}

export function dedupeAllowedUrls(urls: Array<string | null | undefined>): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of urls) {
    if (!raw || typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (!isAllowedTikTokCdnUrl(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
  }
  return result;
}

async function readResponseBytesWithLimit(
  response: Response,
  maxBytes: number
): Promise<Uint8Array> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      void response.body?.cancel().catch(() => {});
      throw new MediaFetchError(
        "TOO_LARGE",
        `Media file exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB per-file limit.`
      );
    }
  }

  if (!response.body) {
    const buf = new Uint8Array(await response.arrayBuffer());
    if (buf.byteLength > maxBytes) {
      throw new MediaFetchError("TOO_LARGE", "Media file exceeds maximum allowed size.");
    }
    return buf;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new MediaFetchError("TOO_LARGE", "Media file exceeds maximum allowed size.");
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return merged;
}

function classifyHttpFailure(status: number): MediaFetchError {
  if (status === 401 || status === 403) {
    return new MediaFetchError(
      "EXPIRED_OR_FORBIDDEN",
      "The TikTok media link expired or access was denied. Try re-extracting the video.",
      status
    );
  }
  if (status === 404 || status === 410) {
    return new MediaFetchError(
      "NOT_FOUND",
      "The original media file is no longer available on TikTok's CDN.",
      status
    );
  }
  if (status === 429) {
    return new MediaFetchError(
      "RATE_LIMITED",
      "TikTok's CDN rate-limited the media request. Please wait a moment and try again.",
      status
    );
  }
  return new MediaFetchError(
    "NETWORK_ERROR",
    `TikTok's CDN responded with HTTP ${status}.`,
    status
  );
}

async function fetchMediaFromCandidates(
  candidateUrls: string[],
  options: { requireBrowserSafe: boolean; maxBytes?: number }
): Promise<FetchedMediaResult> {
  const safeUrls = dedupeAllowedUrls(candidateUrls);
  if (safeUrls.length === 0) {
    throw new MediaFetchError("NOT_FOUND", "No valid media URLs are available for this item.");
  }

  const maxBytes = options.maxBytes ?? MAX_SINGLE_MEDIA_BYTES;
  let lastError: MediaFetchError | null = null;
  let skippedOriginalFormat: DetectedImageFormat | undefined;

  for (const url of safeUrls) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), MEDIA_FETCH_TIMEOUT_MS);

    try {
      const response = await fetch(url, {
        method: "GET",
        redirect: "error",
        signal: controller.signal,
        headers: {
          "User-Agent": TIKTOK_USER_AGENT,
          Referer: "https://www.tiktok.com/",
          Accept: "image/avif,image/webp,image/apng,image/png,image/gif,image/jpeg,image/*,*/*;q=0.8",
        },
      });

      if (!response.ok) {
        clearTimeout(timer);
        void response.body?.cancel().catch(() => {});
        lastError = classifyHttpFailure(response.status);
        continue;
      }

      const bytes = await readResponseBytesWithLimit(response, maxBytes);
      clearTimeout(timer);

      if (bytes.byteLength === 0) {
        lastError = new MediaFetchError("UNSUPPORTED_FORMAT", "Received an empty media file.");
        continue;
      }

      const detected = detectImageFormat(bytes);
      if (!detected) {
        lastError = new MediaFetchError(
          "UNSUPPORTED_FORMAT",
          "The media file is not in a supported image format."
        );
        continue;
      }

      if (options.requireBrowserSafe && !detected.browserSafe) {
        if (!skippedOriginalFormat) {
          skippedOriginalFormat = detected;
        }
        lastError = new MediaFetchError(
          "UNSUPPORTED_FORMAT",
          `Browser preview is not available for ${detected.extension.toUpperCase()} images, though the original file may still be downloaded.`
        );
        continue;
      }

      return {
        bytes,
        format: detected,
        sourceUrl: url,
        skippedOriginalFormat,
      };
    } catch (err) {
      clearTimeout(timer);
      if (err instanceof MediaFetchError) {
        lastError = err;
        continue;
      }
      const isTimeout = err instanceof Error && err.name === "AbortError";
      lastError = new MediaFetchError(
        "NETWORK_ERROR",
        isTimeout
          ? "Timed out while downloading media from TikTok's CDN."
          : "Network error while fetching media from TikTok's CDN."
      );
    }
  }

  throw (
    lastError ??
    new MediaFetchError("NETWORK_ERROR", "Unable to retrieve media from any available CDN URL.")
  );
}

/**
 * Fetch the original full-resolution image/sticker bytes without re-encoding or format conversion.
 */
export async function fetchOriginalMedia(candidateUrls: string[]): Promise<FetchedMediaResult> {
  return fetchMediaFromCandidates(candidateUrls, { requireBrowserSafe: false });
}

/**
 * Fetch a browser-renderable preview image (automatically falls back to JPEG mirror when primary is HEIC/HEIF).
 */
export async function fetchPreviewMedia(candidateUrls: string[]): Promise<FetchedMediaResult> {
  return fetchMediaFromCandidates(candidateUrls, {
    requireBrowserSafe: true,
    maxBytes: 15 * 1024 * 1024,
  });
}

/**
 * Best-effort metadata probe to learn real MIME type and byte size right after extraction.
 * Never throws; returns null if the edge node blocks HEAD/partial GET or times out.
 */
export async function probeMediaMetadata(url: string): Promise<ProbedMediaMetadata | null> {
  if (!isAllowedTikTokCdnUrl(url)) return null;

  const urlHint = inferFormatFromUrl(url);

  // 1. Try lightweight HEAD request first
  const headController = new AbortController();
  const headTimer = setTimeout(() => headController.abort(), PROBE_TIMEOUT_MS);
  let shouldTryPartialGet = false;

  try {
    const res = await fetch(url, {
      method: "HEAD",
      redirect: "error",
      signal: headController.signal,
      headers: {
        "User-Agent": TIKTOK_USER_AGENT,
        Referer: "https://www.tiktok.com/",
      },
    });
    clearTimeout(headTimer);

    if (res.ok) {
      const fmt = formatFromContentType(res.headers.get("content-type"));
      const clRaw = res.headers.get("content-length");
      const cl = clRaw && /^\d+$/.test(clRaw) ? Number(clRaw) : null;
      if (fmt) {
        return {
          mimeType: fmt.mimeType,
          extension: fmt.extension,
          isAnimated: fmt.isAnimated || urlHint.isAnimatedHint,
          fileSizeBytes: cl,
        };
      }
    } else if (res.status === 405 || res.status === 501) {
      shouldTryPartialGet = true;
    }
  } catch {
    clearTimeout(headTimer);
    return null;
  }

  if (!shouldTryPartialGet) return null;

  // 2. Some TikTok CDN edges return 405 on HEAD; inspect first 64 bytes and abort immediately.
  const getController = new AbortController();
  const getTimer = setTimeout(() => getController.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      method: "GET",
      redirect: "error",
      signal: getController.signal,
      headers: {
        "User-Agent": TIKTOK_USER_AGENT,
        Referer: "https://www.tiktok.com/",
      },
    });
    if (!res.ok || !res.body) {
      clearTimeout(getTimer);
      void res.body?.cancel().catch(() => {});
      return null;
    }
    const clRaw = res.headers.get("content-length");
    const cl = clRaw && /^\d+$/.test(clRaw) ? Number(clRaw) : null;
    const headerFmt = formatFromContentType(res.headers.get("content-type"));

    const reader = res.body.getReader();
    const { value } = await reader.read();
    await reader.cancel().catch(() => {});
    clearTimeout(getTimer);

    const magicFmt = value ? detectImageFormat(value) : null;
    const fmt = magicFmt ?? headerFmt;
    if (!fmt) return null;

    return {
      mimeType: fmt.mimeType,
      extension: fmt.extension,
      isAnimated: fmt.isAnimated || urlHint.isAnimatedHint,
      fileSizeBytes: cl,
    };
  } catch {
    clearTimeout(getTimer);
    return null;
  }
}

export async function mapWithConcurrency<T, R>(
  items: T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let nextIndex = 0;

  async function runWorker() {
    while (true) {
      const idx = nextIndex++;
      if (idx >= items.length) return;
      results[idx] = await worker(items[idx], idx);
    }
  }

  const poolSize = Math.max(1, Math.min(concurrency, items.length));
  await Promise.all(Array.from({ length: poolSize }, () => runWorker()));
  return results;
}

function sanitizeToken(value: string, fallback: string, maxLen = 32): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, maxLen);
  return cleaned || fallback;
}

export function buildSingleFilename(params: {
  mediaType: string;
  videoId: string;
  commentId: string;
  extension: string;
}): string {
  const kind = params.mediaType === "image" ? "image" : "sticker";
  const vid = sanitizeToken(params.videoId, "video", 24);
  const cid = sanitizeToken(params.commentId, "item", 24);
  const ext = sanitizeToken(params.extension.toLowerCase(), "bin", 8);
  return `tiktok-${kind}-${vid}-${cid}.${ext}`;
}

export function buildZipEntryFilename(params: {
  index: number;
  totalCount: number;
  mediaType: string;
  commentId: string;
  stickerId: string | null;
  extension: string;
  usedNames: Set<string>;
}): string {
  const digits = Math.max(2, String(params.totalCount).length);
  const prefix = String(params.index + 1).padStart(digits, "0");
  const kind = params.mediaType === "image" ? "image" : "sticker";
  const idPart = sanitizeToken(params.stickerId || params.commentId, `item${params.index + 1}`, 24);
  const ext = sanitizeToken(params.extension.toLowerCase(), "bin", 8);

  let candidate = `${prefix}-${kind}-${idPart}.${ext}`;
  let suffix = 2;
  while (params.usedNames.has(candidate)) {
    candidate = `${prefix}-${kind}-${idPart}-${suffix}.${ext}`;
    suffix++;
  }
  params.usedNames.add(candidate);
  return candidate;
}

export function buildZipArchiveFilename(videoId: string | null, count: number): string {
  const vid = videoId ? sanitizeToken(videoId, "media", 24) : "media";
  return `tiktok-stickers-${vid}-${count}.zip`;
}

export function formatBytes(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
