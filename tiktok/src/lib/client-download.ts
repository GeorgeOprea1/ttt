"use client";

export type SaveMethod = "downloaded" | "shared" | "opened" | "cancelled";

export interface SaveResult {
  method: SaveMethod;
  error?: string;
}

export function isIosDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  const ua = navigator.userAgent || "";
  // iPhone, iPod, iPad (older) and iPadOS 13+ which reports as Macintosh but has touch points
  if (/iPad|iPhone|iPod/i.test(ua)) return true;
  if (/Macintosh/i.test(ua) && typeof navigator.maxTouchPoints === "number" && navigator.maxTouchPoints > 1) {
    return true;
  }
  return false;
}

export function isAndroidDevice(): boolean {
  if (typeof navigator === "undefined") return false;
  return /Android/i.test(navigator.userAgent || "");
}

export function canWebShareFiles(files: File[]): boolean {
  if (typeof navigator === "undefined") return false;
  const nav = navigator as Navigator & {
    canShare?: (data?: ShareData & { files?: File[] }) => boolean;
    share?: (data?: ShareData & { files?: File[] }) => Promise<void>;
  };
  if (typeof nav.share !== "function") return false;
  if (typeof nav.canShare === "function") {
    try {
      return nav.canShare({ files });
    } catch {
      return false;
    }
  }
  // Some browsers expose share() for files without canShare()
  return true;
}

export function getExtensionFromFilename(filename: string): string | null {
  const clean = filename.split("?")[0]?.split("#")[0] ?? filename;
  const idx = clean.lastIndexOf(".");
  if (idx <= 0 || idx === clean.length - 1) return null;
  return clean.slice(idx + 1).toLowerCase();
}

export function getFormatLabelFromFilename(filename: string, mimeType?: string | null): string {
  const ext = getExtensionFromFilename(filename);
  if (ext) {
    if (ext === "jpg" || ext === "jpeg") return "JPEG";
    if (ext === "png") return "PNG";
    if (ext === "gif") return "GIF";
    if (ext === "webp") return "WEBP";
    if (ext === "apng") return "APNG";
    if (ext === "heic") return "HEIC";
    if (ext === "heif") return "HEIF";
    if (ext === "avif") return "AVIF";
    if (ext === "mp4") return "MP4";
    if (ext === "webm") return "WEBM";
    if (ext === "mov") return "MOV";
    if (ext === "zip") return "ZIP";
    return ext.toUpperCase();
  }
  if (mimeType) {
    const m = mimeType.split(";")[0]?.trim().toLowerCase();
    if (m === "image/jpeg") return "JPEG";
    if (m === "image/png") return "PNG";
    if (m === "image/gif") return "GIF";
    if (m === "image/webp") return "WEBP";
    if (m === "image/heic") return "HEIC";
    if (m === "image/heif") return "HEIF";
    if (m === "image/avif") return "AVIF";
    if (m === "video/mp4") return "MP4";
    if (m === "application/zip") return "ZIP";
  }
  return "FILE";
}

function triggerAnchorDownload(blob: Blob, filename: string): void {
  const objectUrl = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = objectUrl;
  anchor.download = filename;
  anchor.rel = "noopener";
  anchor.style.display = "none";
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  // Keep the object URL alive long enough for mobile browsers to hand off the download
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

function openBlobInNewTab(blob: Blob): void {
  const objectUrl = URL.createObjectURL(blob);
  window.open(objectUrl, "_blank", "noopener,noreferrer");
  setTimeout(() => URL.revokeObjectURL(objectUrl), 60_000);
}

async function tryShareFile(file: File): Promise<SaveResult | null> {
  if (!canWebShareFiles([file])) return null;
  const nav = navigator as Navigator & {
    share?: (data?: ShareData & { files?: File[] }) => Promise<void>;
  };
  if (typeof nav.share !== "function") return null;
  try {
    await nav.share({ files: [file] });
    return { method: "shared" };
  } catch (err) {
    const name = err instanceof Error ? err.name : "";
    if (name === "AbortError") {
      return { method: "cancelled" };
    }
    // NotAllowedError, TypeError, or other share failures: allow fallback
    return null;
  }
}

/**
 * Save a file blob using the most appropriate native mechanism for the current platform.
 * - iOS/iPadOS: prefers Web Share API with files (enables "Save to Files" and "Save Image/Video to Photos").
 * - Android/Desktop: uses an anchor download to trigger the browser's native download manager.
 * - Fallbacks: Web Share if available, otherwise open in a new tab for manual save.
 * Preserves original bytes and format (no transcoding).
 */
export async function saveBlobCrossPlatform(
  blob: Blob,
  filename: string,
  mimeType?: string
): Promise<SaveResult> {
  const effectiveType = mimeType || blob.type || "application/octet-stream";
  const file = new File([blob], filename, { type: effectiveType, lastModified: Date.now() });
  const isIos = isIosDevice();

  // On iOS/iPadOS, prefer the native share sheet so users can Save to Files or Save to Photos
  if (isIos) {
    const shared = await tryShareFile(file);
    if (shared) return shared;

    // Fallback: attempt anchor download (supported in modern iOS Safari)
    try {
      triggerAnchorDownload(blob, filename);
      return { method: "downloaded" };
    } catch {
      // continue to final fallback
    }

    try {
      openBlobInNewTab(blob);
      return { method: "opened" };
    } catch {
      return { method: "opened", error: "Unable to open the file for saving." };
    }
  }

  // Android and desktop: trigger native browser download (Chrome download notification/progress)
  try {
    triggerAnchorDownload(blob, filename);
    return { method: "downloaded" };
  } catch {
    // continue to fallbacks
  }

  // Fallback: share sheet if available
  const shared = await tryShareFile(file);
  if (shared) return shared;

  // Last resort: open in a new tab so the user can use browser controls to save/share
  try {
    openBlobInNewTab(blob);
    return { method: "opened" };
  } catch {
    return { method: "opened", error: "Unable to start the download automatically." };
  }
}

export function formatBytesCompact(bytes: number | null | undefined): string | null {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
