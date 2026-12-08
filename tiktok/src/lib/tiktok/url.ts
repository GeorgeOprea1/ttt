import type { ExtractionErrorCode } from "@/lib/types";

export const TIKTOK_USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const ALLOWED_TIKTOK_HOST_SUFFIXES = ["tiktok.com"];

const ALLOWED_CDN_HOST_SUFFIXES = [
  "tiktokcdn.com",
  "tiktokcdn-us.com",
  "tiktokcdn-eu.com",
  "tiktokcdn-in.com",
  "ttwstatic.com",
  "muscdn.com",
  "byteimg.com",
  "ibytedtos.com",
  "byteoversea.com",
  "tiktokv.com",
];

const MAX_REDIRECT_HOPS = 6;
const REDIRECT_TIMEOUT_MS = 10_000;

export class TikTokUrlError extends Error {
  public readonly code: ExtractionErrorCode;

  constructor(code: ExtractionErrorCode, message: string) {
    super(message);
    this.name = "TikTokUrlError";
    this.code = code;
  }
}

export interface ResolvedTikTokUrl {
  inputUrl: string;
  canonicalUrl: string;
  videoId: string;
  authorFromUrl: string | null;
  postKind: "video" | "photo";
}

function matchesHostSuffix(hostname: string, suffixes: string[]): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  if (!host || /^(\d{1,3}\.){3}\d{1,3}$/.test(host) || host.includes(":")) {
    return false;
  }
  return suffixes.some((suffix) => host === suffix || host.endsWith(`.${suffix}`));
}

export function isAllowedTikTokHost(hostname: string): boolean {
  return matchesHostSuffix(hostname, ALLOWED_TIKTOK_HOST_SUFFIXES);
}

export function isAllowedTikTokCdnUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== "string" || rawUrl.length > 4096) {
    return false;
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") {
    return false;
  }
  if (parsed.username || parsed.password) {
    return false;
  }
  if (parsed.port && parsed.port !== "443") {
    return false;
  }
  return matchesHostSuffix(parsed.hostname, ALLOWED_CDN_HOST_SUFFIXES);
}

export function parseUrlExpiresAt(rawUrl: string): Date | null {
  try {
    const parsed = new URL(rawUrl);
    const expiresRaw = parsed.searchParams.get("x-expires");
    if (!expiresRaw || !/^\d{9,11}$/.test(expiresRaw)) {
      return null;
    }
    const seconds = Number(expiresRaw);
    if (!Number.isFinite(seconds) || seconds <= 0) {
      return null;
    }
    const date = new Date(seconds * 1000);
    if (Number.isNaN(date.getTime())) {
      return null;
    }
    return date;
  } catch {
    return null;
  }
}

function normalizeRawInput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TikTokUrlError("INVALID_URL", "Please paste a TikTok video URL.");
  }
  if (trimmed.length > 2048) {
    throw new TikTokUrlError("INVALID_URL", "The provided URL is too long.");
  }
  // Allow pasting bare tiktok domains like www.tiktok.com/... or vm.tiktok.com/...
  if (
    !/^https?:\/\//i.test(trimmed) &&
    /^(?:[a-z0-9-]+\.)*tiktok\.com\//i.test(trimmed)
  ) {
    return `https://${trimmed}`;
  }
  return trimmed;
}

function parseVideoFromUrl(
  url: URL
): { videoId: string; author: string | null; postKind: "video" | "photo" } | null {
  const path = url.pathname;

  // /@username/video/7631024397754600735 or /@username/photo/7631024397754600735
  const userPostMatch = path.match(/^\/@([^/?#]+)\/(video|photo)\/(\d{15,24})(?:\/|$)/i);
  if (userPostMatch) {
    return {
      author: userPostMatch[1],
      postKind: userPostMatch[2].toLowerCase() === "photo" ? "photo" : "video",
      videoId: userPostMatch[3],
    };
  }

  // /video/7631024397754600735 or /photo/7631024397754600735 or /share/video/...
  const directMatch = path.match(/^\/(?:share\/)?(video|photo)\/(\d{15,24})(?:\/|$)/i);
  if (directMatch) {
    return {
      author: null,
      postKind: directMatch[1].toLowerCase() === "photo" ? "photo" : "video",
      videoId: directMatch[2],
    };
  }

  // /v/7631024397754600735.html (m.tiktok.com)
  const mobileMatch = path.match(/^\/v\/(\d{15,24})(?:\.html)?(?:\/|$)/i);
  if (mobileMatch) {
    return {
      author: null,
      postKind: "video",
      videoId: mobileMatch[1],
    };
  }

  // /embed/v2/7631024397754600735 or /embed/7631024397754600735
  const embedMatch = path.match(/^\/embed\/(?:v2\/)?(\d{15,24})(?:\/|$)/i);
  if (embedMatch) {
    return {
      author: null,
      postKind: "video",
      videoId: embedMatch[1],
    };
  }

  // Fallback query parameters occasionally used in mobile share redirects
  const shareItemId = url.searchParams.get("share_item_id") || url.searchParams.get("item_id");
  if (shareItemId && /^\d{15,24}$/.test(shareItemId)) {
    return {
      author: null,
      postKind: "video",
      videoId: shareItemId,
    };
  }

  return null;
}

function isShortTikTokLink(url: URL): boolean {
  const host = url.hostname.toLowerCase();
  const path = url.pathname;

  if (host === "vm.tiktok.com" || host === "vt.tiktok.com") {
    return /^\/[A-Za-z0-9_-]{4,}\/?$/.test(path);
  }

  if (isAllowedTikTokHost(host)) {
    return (
      /^\/t\/[A-Za-z0-9_-]{4,}\/?$/i.test(path) ||
      /^\/Z[A-Za-z0-9_-]{5,}\/?$/.test(path)
    );
  }

  return false;
}

function buildCanonicalUrl(
  videoId: string,
  author: string | null,
  postKind: "video" | "photo"
): string {
  const safeAuthor = author && /^[A-Za-z0-9._-]{1,64}$/.test(author) ? author : null;
  if (safeAuthor) {
    return `https://www.tiktok.com/@${safeAuthor}/${postKind}/${videoId}`;
  }
  return `https://www.tiktok.com/@tiktok/${postKind}/${videoId}`;
}

export async function resolveTikTokUrl(rawInput: string): Promise<ResolvedTikTokUrl> {
  const normalized = normalizeRawInput(rawInput);

  let parsed: URL;
  try {
    parsed = new URL(normalized);
  } catch {
    throw new TikTokUrlError(
      "INVALID_URL",
      "That doesn't look like a valid URL. Paste a public TikTok video link such as https://www.tiktok.com/@username/video/1234567890."
    );
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new TikTokUrlError(
      "INVALID_URL",
      "Only HTTP/HTTPS TikTok video URLs are supported."
    );
  }

  if (parsed.username || parsed.password) {
    throw new TikTokUrlError("INVALID_URL", "URLs containing credentials are not allowed.");
  }

  if (!isAllowedTikTokHost(parsed.hostname)) {
    throw new TikTokUrlError(
      "UNSUPPORTED_URL",
      "Only public tiktok.com video URLs are supported (including vm.tiktok.com, vt.tiktok.com, and m.tiktok.com links)."
    );
  }

  // Upgrade http:// tiktok URLs to https://
  if (parsed.protocol === "http:") {
    parsed.protocol = "https:";
  }

  if (parsed.port && parsed.port !== "443") {
    throw new TikTokUrlError("INVALID_URL", "Non-standard ports are not supported.");
  }

  const direct = parseVideoFromUrl(parsed);
  if (direct) {
    return {
      inputUrl: normalized,
      canonicalUrl: buildCanonicalUrl(direct.videoId, direct.author, direct.postKind),
      videoId: direct.videoId,
      authorFromUrl: direct.author,
      postKind: direct.postKind,
    };
  }

  if (!isShortTikTokLink(parsed)) {
    // Distinguish profile links or live streams for clearer feedback
    if (/^\/@[^/]+\/live\/?$/i.test(parsed.pathname)) {
      throw new TikTokUrlError(
        "UNSUPPORTED_URL",
        "TikTok LIVE streams are not supported. Please paste a link to a regular public TikTok video or photo post."
      );
    }
    if (/^\/@[^/]+\/?$/i.test(parsed.pathname)) {
      throw new TikTokUrlError(
        "UNSUPPORTED_URL",
        "That looks like a TikTok profile link. Please paste a link to a specific public TikTok video."
      );
    }
    throw new TikTokUrlError(
      "UNSUPPORTED_URL",
      "Could not find a video ID in that TikTok URL. Paste a direct video link (/@user/video/...) or a TikTok share link (vm.tiktok.com / vt.tiktok.com / /t/...)."
    );
  }

  // Follow short-link redirects strictly within *.tiktok.com
  let currentUrl = parsed;
  for (let hop = 0; hop < MAX_REDIRECT_HOPS; hop++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REDIRECT_TIMEOUT_MS);

    let response: Response;
    try {
      response = await fetch(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          "User-Agent": TIKTOK_USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
        },
      });
    } catch (err) {
      clearTimeout(timer);
      const isTimeout = err instanceof Error && err.name === "AbortError";
      throw new TikTokUrlError(
        "NETWORK_ERROR",
        isTimeout
          ? "Timed out while resolving the TikTok short link. Please try again or paste the full video URL."
          : "Could not reach TikTok to resolve this short link. Please check the URL or try again later."
      );
    }

    const location = response.headers.get("location");
    if (response.status >= 300 && response.status < 400 && location) {
      clearTimeout(timer);
      // Cancel body stream immediately since we only need Location
      void response.body?.cancel().catch(() => {});

      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        throw new TikTokUrlError(
          "UNSUPPORTED_URL",
          "TikTok returned a malformed redirect URL for this short link."
        );
      }

      if (nextUrl.protocol !== "https:" || !isAllowedTikTokHost(nextUrl.hostname)) {
        throw new TikTokUrlError(
          "UNSUPPORTED_URL",
          "This short link redirected outside of tiktok.com and was blocked for safety."
        );
      }

      if (nextUrl.pathname.toLowerCase().startsWith("/login")) {
        throw new TikTokUrlError(
          "PRIVATE_VIDEO",
          "TikTok redirected this link to a login page. Private or login-restricted videos cannot be accessed."
        );
      }

      const resolved = parseVideoFromUrl(nextUrl);
      if (resolved) {
        return {
          inputUrl: normalized,
          canonicalUrl: buildCanonicalUrl(resolved.videoId, resolved.author, resolved.postKind),
          videoId: resolved.videoId,
          authorFromUrl: resolved.author,
          postKind: resolved.postKind,
        };
      }

      currentUrl = nextUrl;
      continue;
    }

    if (response.status === 429) {
      clearTimeout(timer);
      void response.body?.cancel().catch(() => {});
      throw new TikTokUrlError(
        "RATE_LIMITED",
        "TikTok rate-limited the short-link lookup. Please wait a moment or paste the full video URL."
      );
    }

    if (response.status === 404 || response.status === 410) {
      clearTimeout(timer);
      void response.body?.cancel().catch(() => {});
      throw new TikTokUrlError(
        "VIDEO_NOT_FOUND",
        "This TikTok short link was not found or has expired."
      );
    }

    // Some short links render an HTML page containing the canonical video URL
    if (response.ok) {
      try {
        const html = await response.text();
        clearTimeout(timer);
        const canonicalMatch = html.match(
          /https:\/\/(?:www\.|m\.)?tiktok\.com\/@[^"'\s<>]+\/(?:video|photo)\/\d{15,24}/i
        );
        if (canonicalMatch) {
          const foundUrl = new URL(canonicalMatch[0]);
          const found = parseVideoFromUrl(foundUrl);
          if (found) {
            return {
              inputUrl: normalized,
              canonicalUrl: buildCanonicalUrl(found.videoId, found.author, found.postKind),
              videoId: found.videoId,
              authorFromUrl: found.author,
              postKind: found.postKind,
            };
          }
        }
      } catch {
        clearTimeout(timer);
      }
    } else {
      clearTimeout(timer);
      void response.body?.cancel().catch(() => {});
    }

    throw new TikTokUrlError(
      "VIDEO_NOT_FOUND",
      "Could not resolve this TikTok short link to a public video. It may be deleted, private, or expired."
    );
  }

  throw new TikTokUrlError(
    "NETWORK_ERROR",
    "Too many redirects while resolving this TikTok short link. Try pasting the full video URL instead."
  );
}
