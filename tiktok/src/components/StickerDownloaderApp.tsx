"use client";

import {
  AlertCircle,
  AlertTriangle,
  Archive,
  CheckCircle2,
  ChevronDown,
  Download,
  FileArchive,
  Info,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { type FormEvent, useCallback, useMemo, useState } from "react";
import { StickerCard } from "@/components/StickerCard";
import { StickerPreviewModal } from "@/components/StickerPreviewModal";
import type {
  ExtractedStickerDTO,
  ExtractErrorResponse,
  ExtractionErrorCode,
  ExtractionJobDTO,
  ExtractSuccessResponse,
  RecentJobDTO,
} from "@/lib/types";

interface StickerDownloaderAppProps {
  initialJob: ExtractionJobDTO | null;
  initialStickers: ExtractedStickerDTO[];
  initialRecentJobs: RecentJobDTO[];
}

type MediaFilter = "all" | "stickers" | "images";

type DownloadPhase = "idle" | "starting" | "started" | "error";

interface DownloadStatus {
  phase: DownloadPhase;
  mode: "single" | "zip" | null;
  filename: string | null;
  format: string | null;
  itemCount: number;
  message: string;
  details?: string;
}

const MAX_DOWNLOAD_BATCH = 100;

function getErrorHeading(code: ExtractionErrorCode | null): string {
  switch (code) {
    case "INVALID_URL":
      return "Invalid URL";
    case "UNSUPPORTED_URL":
      return "Unsupported Link";
    case "VIDEO_NOT_FOUND":
      return "Video Not Found";
    case "PRIVATE_VIDEO":
      return "Private or Restricted Video";
    case "REGION_RESTRICTED":
      return "Video Unavailable";
    case "COMMENTS_DISABLED":
      return "Comments Disabled";
    case "COMMENTS_UNAVAILABLE":
      return "Comments Unavailable";
    case "RATE_LIMITED":
      return "Rate Limited by TikTok";
    case "BLOCKED":
      return "Request Blocked by TikTok";
    case "NETWORK_ERROR":
      return "Connection Error";
    default:
      return "Extraction Failed";
  }
}

function updateBrowserJobParam(jobId: string | null) {
  if (typeof window === "undefined") return;
  try {
    const url = new URL(window.location.href);
    if (jobId) {
      url.searchParams.set("job", jobId);
    } else {
      url.searchParams.delete("job");
    }
    window.history.replaceState(null, "", url.toString());
  } catch {
    // Ignore history API errors
  }
}

function createIdleDownloadStatus(): DownloadStatus {
  return {
    phase: "idle",
    mode: null,
    filename: null,
    format: null,
    itemCount: 0,
    message: "",
  };
}

function sanitizeFilenameToken(value: string, fallback: string, maxLen = 32): string {
  const cleaned = value.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, maxLen);
  return cleaned || fallback;
}

function buildSingleFilenameClient(sticker: ExtractedStickerDTO): string {
  const kind = sticker.mediaType === "image" ? "image" : "sticker";
  const vid = sanitizeFilenameToken(sticker.videoId, "video", 24);
  const cid = sanitizeFilenameToken(sticker.commentId, "item", 24);
  const ext = sanitizeFilenameToken((sticker.fileExtension || "bin").toLowerCase(), "bin", 8);
  return `tiktok-${kind}-${vid}-${cid}.${ext}`;
}

function buildZipFilenameClient(videoId: string | null | undefined, count: number): string {
  const vid = sanitizeFilenameToken(videoId || "media", "media", 24);
  return `tiktok-stickers-${vid}-${count}.zip`;
}

function getDownloadFrame(): HTMLIFrameElement {
  const iframeName = "tiktok-download-frame";
  let iframe = document.querySelector(`iframe[name="${iframeName}"]`) as HTMLIFrameElement | null;
  if (!iframe) {
    iframe = document.createElement("iframe");
    iframe.name = iframeName;
    iframe.style.display = "none";
    iframe.setAttribute("aria-hidden", "true");
    iframe.tabIndex = -1;
    document.body.appendChild(iframe);
  }
  return iframe;
}

function triggerNativeFileDownload(ids: string[]): HTMLIFrameElement {
  const iframe = getDownloadFrame();
  // Reset src to avoid stale document state
  try {
    iframe.src = "about:blank";
  } catch {
    // ignore
  }

  const form = document.createElement("form");
  form.method = "GET";
  form.action = "/api/download";
  form.target = iframe.name;
  form.style.display = "none";

  const input = document.createElement("input");
  input.type = "hidden";
  input.name = "ids";
  input.value = ids.join(",");
  form.appendChild(input);

  document.body.appendChild(form);
  form.submit();
  form.remove();
  return iframe;
}

export function StickerDownloaderApp({
  initialJob,
  initialStickers,
  initialRecentJobs,
}: StickerDownloaderAppProps) {
  const [urlInput, setUrlInput] = useState<string>(
    initialJob?.canonicalUrl ?? initialJob?.inputUrl ?? ""
  );
  const [includeReplies, setIncludeReplies] = useState<boolean>(
    initialJob?.includeReplies ?? true
  );
  const [job, setJob] = useState<ExtractionJobDTO | null>(initialJob);
  const [stickers, setStickers] = useState<ExtractedStickerDTO[]>(initialStickers);
  const [recentJobs, setRecentJobs] = useState<RecentJobDTO[]>(initialRecentJobs);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [failedDownloadIds, setFailedDownloadIds] = useState<Set<string>>(new Set());
  const [filter, setFilter] = useState<MediaFilter>("all");
  const [previewSticker, setPreviewSticker] = useState<ExtractedStickerDTO | null>(null);

  const [isExtracting, setIsExtracting] = useState(false);
  const [isLoadingMore, setIsLoadingMore] = useState(false);
  const [isLoadingJob, setIsLoadingJob] = useState(false);

  const [errorState, setErrorState] = useState<{
    code: ExtractionErrorCode | null;
    message: string;
  } | null>(
    initialJob?.status === "failed" && initialJob.errorMessage
      ? { code: initialJob.errorCode, message: initialJob.errorMessage }
      : null
  );
  const [loadMoreNotice, setLoadMoreNotice] = useState<string | null>(null);
  const [downloadStatus, setDownloadStatus] = useState<DownloadStatus>(createIdleDownloadStatus());

  const isDownloading = downloadStatus.phase === "starting";

  const stickerCount = useMemo(
    () => stickers.filter((s) => s.mediaType !== "image").length,
    [stickers]
  );
  const imageCount = useMemo(
    () => stickers.filter((s) => s.mediaType === "image").length,
    [stickers]
  );
  const showFilterTabs = stickerCount > 0 && imageCount > 0;

  const visibleStickers = useMemo(() => {
    if (filter === "stickers") return stickers.filter((s) => s.mediaType !== "image");
    if (filter === "images") return stickers.filter((s) => s.mediaType === "image");
    return stickers;
  }, [stickers, filter]);

  const allVisibleSelected = useMemo(() => {
    if (visibleStickers.length === 0) return false;
    return visibleStickers.every((s) => selectedIds.has(s.id));
  }, [visibleStickers, selectedIds]);

  const selectedCount = selectedIds.size;
  const exceedsBatchLimit = selectedCount > MAX_DOWNLOAD_BATCH;
  const isBusy = isExtracting || isLoadingJob;

  const refreshRecentJobs = useCallback(async () => {
    try {
      const res = await fetch("/api/jobs", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as { ok?: boolean; jobs?: RecentJobDTO[] };
      if (data.ok && Array.isArray(data.jobs)) {
        setRecentJobs(data.jobs);
      }
    } catch {
      // Non-critical
    }
  }, []);

  const runExtraction = useCallback(
    async (targetUrl: string) => {
      const trimmed = targetUrl.trim();
      if (!trimmed) {
        setErrorState({
          code: "INVALID_URL",
          message: "Please paste a public TikTok video URL first.",
        });
        return;
      }

      setIsExtracting(true);
      setErrorState(null);
      setLoadMoreNotice(null);
      setDownloadStatus(createIdleDownloadStatus());
      setFailedDownloadIds(new Set());
      setSelectedIds(new Set());
      setFilter("all");
      setPreviewSticker(null);

      try {
        const res = await fetch("/api/extract", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ url: trimmed, includeReplies }),
        });

        const data = (await res.json()) as ExtractSuccessResponse | ExtractErrorResponse;

        if (!res.ok || !data.ok) {
          const errData = data as ExtractErrorResponse;
          setErrorState({
            code: errData.errorCode ?? "INTERNAL_ERROR",
            message: errData.error || "Could not extract stickers from this video.",
          });
          if (errData.job) {
            setJob(errData.job);
            setStickers([]);
            updateBrowserJobParam(errData.job.id);
          } else {
            setJob(null);
            setStickers([]);
            updateBrowserJobParam(null);
          }
          return;
        }

        setJob(data.job);
        setStickers(data.stickers);
        updateBrowserJobParam(data.job.id);
        if (data.stickers.length > 0) {
          void refreshRecentJobs();
        }
      } catch {
        setErrorState({
          code: "NETWORK_ERROR",
          message:
            "Could not reach the server to process this video. Check your connection and try again.",
        });
      } finally {
        setIsExtracting(false);
      }
    },
    [includeReplies, refreshRecentJobs]
  );

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (isExtracting || isLoadingMore || isLoadingJob || isDownloading) return;
    void runExtraction(urlInput);
  };

  const handleLoadRecentJob = async (jobId: string) => {
    if (isExtracting || isLoadingMore || isLoadingJob || isDownloading) return;
    setIsLoadingJob(true);
    setErrorState(null);
    setLoadMoreNotice(null);
    setDownloadStatus(createIdleDownloadStatus());
    setFailedDownloadIds(new Set());
    setSelectedIds(new Set());
    setFilter("all");
    setPreviewSticker(null);

    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
        cache: "no-store",
      });
      const data = (await res.json()) as {
        ok?: boolean;
        job?: ExtractionJobDTO;
        stickers?: ExtractedStickerDTO[];
        error?: string;
      };
      if (!res.ok || !data.ok || !data.job || !data.stickers) {
        setErrorState({
          code: "VIDEO_NOT_FOUND",
          message: data.error || "Could not load that previous extraction.",
        });
        return;
      }
      setJob(data.job);
      setStickers(data.stickers);
      setUrlInput(data.job.canonicalUrl ?? data.job.inputUrl);
      setIncludeReplies(data.job.includeReplies);
      updateBrowserJobParam(data.job.id);
    } catch {
      setErrorState({
        code: "NETWORK_ERROR",
        message: "Failed to load the saved extraction.",
      });
    } finally {
      setIsLoadingJob(false);
    }
  };

  const handleScanMore = async () => {
    if (!job || !job.hasMore || isLoadingMore || isExtracting || isDownloading) return;
    setIsLoadingMore(true);
    setLoadMoreNotice(null);
    setErrorState(null);

    try {
      const res = await fetch(`/api/jobs/${encodeURIComponent(job.id)}/more`, {
        method: "POST",
      });
      const data = (await res.json()) as ExtractSuccessResponse | ExtractErrorResponse;

      if (!res.ok || !data.ok) {
        const errData = data as ExtractErrorResponse;
        setLoadMoreNotice(errData.error || "Could not load additional comments.");
        return;
      }

      setJob(data.job);
      setStickers(data.stickers);
      const added = data.newCount ?? 0;
      if (added > 0) {
        setLoadMoreNotice(
          `Found ${added} new ${added === 1 ? "item" : "items"} in additional comments.`
        );
        void refreshRecentJobs();
      } else {
        setLoadMoreNotice("No new stickers or images were found in that batch of comments.");
      }
    } catch {
      setLoadMoreNotice("Network error while scanning more comments. Please try again.");
    } finally {
      setIsLoadingMore(false);
    }
  };

  const handleToggleSticker = useCallback((id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }, []);

  const handleSelectAll = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const s of visibleStickers) {
        next.add(s.id);
      }
      return next;
    });
  };

  const handleDeselectAll = () => {
    setSelectedIds(new Set());
  };

  const jobVideoId = job?.videoId ?? "media";

  const downloadByIds = useCallback(
    (ids: string[]) => {
      if (isDownloading) return;
      const uniqueIds = Array.from(new Set(ids)).filter(Boolean);
      if (uniqueIds.length === 0) return;

      if (uniqueIds.length > MAX_DOWNLOAD_BATCH) {
        setDownloadStatus({
          phase: "error",
          mode: uniqueIds.length > 1 ? "zip" : "single",
          filename: null,
          format: null,
          itemCount: uniqueIds.length,
          message: `You can download up to ${MAX_DOWNLOAD_BATCH} items at a time.`,
          details: "Please select fewer items and try again.",
        });
        return;
      }

      const mode: "single" | "zip" = uniqueIds.length > 1 ? "zip" : "single";
      const firstSticker =
        uniqueIds.length === 1 ? stickers.find((s) => s.id === uniqueIds[0]) ?? null : null;
      const filename =
        mode === "zip"
          ? buildZipFilenameClient(jobVideoId, uniqueIds.length)
          : firstSticker
            ? buildSingleFilenameClient(firstSticker)
            : `tiktok-sticker-${jobVideoId}`;
      const format =
        mode === "zip" ? "ZIP" : (firstSticker?.formatLabel ?? "FILE");

      // Prevent accidental duplicate download requests
      setFailedDownloadIds(new Set());
      setDownloadStatus({
        phase: "starting",
        mode,
        filename,
        format,
        itemCount: uniqueIds.length,
        message: `Starting download: ${filename}`,
        details:
          mode === "zip"
            ? `${format} · ${uniqueIds.length} items · Original quality preserved`
            : `${format} · Original quality preserved`,
      });

      try {
        // Trigger a real native browser download synchronously (preserves user activation)
        const iframe = triggerNativeFileDownload(uniqueIds);

        // Detect server-side error responses (JSON) loaded into the hidden iframe.
        // Successful file downloads (attachment) typically won't expose a readable JSON document.
        iframe.onload = () => {
          try {
            const doc = iframe.contentDocument;
            if (!doc) return;
            const text = (doc.body?.innerText || doc.documentElement?.textContent || "").trim();
            if (!text || !(text.startsWith("{") || text.startsWith("["))) return;
            const parsed = JSON.parse(text) as { ok?: boolean; error?: string };
            if (parsed && parsed.ok === false) {
              setDownloadStatus({
                phase: "error",
                mode,
                filename,
                format,
                itemCount: uniqueIds.length,
                message: parsed.error || "Download failed. Please try again.",
                details: "The server could not prepare this download.",
              });
            }
          } catch {
            // Ignore: likely a non-readable/download response
          }
        };

        // After a short delay without a detectable error, report that the browser download was requested.
        window.setTimeout(() => {
          setDownloadStatus((prev) => {
            if (prev.phase !== "starting" || prev.filename !== filename) return prev;
            return {
              ...prev,
              phase: "started",
              message: `Download requested: ${filename}`,
              details:
                mode === "zip"
                  ? `${format} · ${uniqueIds.length} items. Check your browser downloads or Files app.`
                  : `${format} · Check your browser downloads, notification area, or Files app.`,
            };
          });
        }, 1500);
      } catch {
        setDownloadStatus({
          phase: "error",
          mode,
          filename,
          format,
          itemCount: uniqueIds.length,
          message: "Could not start the browser download.",
          details: "Please try again. On iPhone, allow downloads in Safari settings if prompted.",
        });
      }
    },
    [isDownloading, jobVideoId, stickers]
  );

  const handleDownloadSelected = useCallback(() => {
    if (selectedCount === 0 || isDownloading || exceedsBatchLimit) return;
    downloadByIds(Array.from(selectedIds));
  }, [downloadByIds, exceedsBatchLimit, isDownloading, selectedCount, selectedIds]);

  const handleDownloadSingle = useCallback(
    (sticker: ExtractedStickerDTO) => {
      downloadByIds([sticker.id]);
    },
    [downloadByIds]
  );

  const dismissDownloadStatus = () => {
    if (isDownloading) return;
    setDownloadStatus(createIdleDownloadStatus());
  };

  return (
    <div className="mx-auto flex min-h-screen w-full max-w-5xl flex-col px-4 py-6 sm:px-6 sm:py-10">
      {/* Header */}
      <header className="mb-6 sm:mb-8">
        <div className="mb-3 inline-flex items-center gap-2 rounded-full border border-teal-200/70 bg-white/70 px-3 py-1 text-xs font-medium text-teal-700 shadow-sm backdrop-blur">
          <Sparkles className="h-3.5 w-3.5" aria-hidden="true" />
          Simple · Fast · Original quality
        </div>
        <h1 className="text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">
          TikTok Sticker Downloader
        </h1>
        <p className="mt-2 max-w-2xl text-sm leading-relaxed text-slate-600 sm:text-base">
          Paste a public TikTok video link to extract stickers and images from the comments, then
          download only the ones you want in their original format.
        </p>
      </header>

      <main className="flex-1 space-y-4 sm:space-y-5">
        {/* URL Extraction Form */}
        <section
          aria-label="Extract stickers from TikTok URL"
          className="rounded-2xl border border-slate-200/80 bg-white/90 p-4 shadow-sm backdrop-blur sm:p-5"
        >
          <form onSubmit={handleSubmit} className="space-y-3.5" noValidate>
            <div className="flex flex-col gap-2.5 sm:flex-row">
              <div className="relative flex-1">
                <label htmlFor="tiktok-url-input" className="sr-only">
                  TikTok video URL
                </label>
                <input
                  id="tiktok-url-input"
                  name="url"
                  type="url"
                  inputMode="url"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={urlInput}
                  onChange={(e) => setUrlInput(e.target.value)}
                  disabled={isBusy}
                  placeholder="Paste a TikTok video URL (e.g. https://www.tiktok.com/@user/video/...)"
                  className="h-12 w-full rounded-xl border border-slate-200 bg-slate-50/60 pr-10 pl-4 text-sm text-slate-900 shadow-inner transition placeholder:text-slate-400 focus:border-teal-500 focus:bg-white focus:ring-4 focus:ring-teal-500/10 focus:outline-none disabled:cursor-not-allowed disabled:bg-slate-100 disabled:text-slate-500"
                />
                {urlInput && !isBusy && (
                  <button
                    type="button"
                    onClick={() => {
                      setUrlInput("");
                      setErrorState(null);
                    }}
                    aria-label="Clear URL"
                    className="absolute top-1/2 right-2.5 inline-flex h-8 w-8 -translate-y-1/2 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </div>

              <button
                type="submit"
                disabled={isBusy || isLoadingMore || isDownloading}
                className="inline-flex h-12 shrink-0 items-center justify-center gap-2 rounded-xl bg-teal-600 px-5 text-sm font-semibold text-white shadow-sm transition-all hover:bg-teal-700 hover:shadow active:scale-[0.98] focus:outline-none focus-visible:ring-4 focus-visible:ring-teal-500/30 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600"
              >
                {isExtracting ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    Extracting...
                  </>
                ) : (
                  <>
                    <Download className="h-4 w-4" aria-hidden="true" />
                    Extract Stickers
                  </>
                )}
              </button>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-500">
              <label className="inline-flex cursor-pointer items-center gap-2 select-none text-slate-700">
                <input
                  type="checkbox"
                  checked={includeReplies}
                  disabled={isBusy}
                  onChange={(e) => setIncludeReplies(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-teal-600 accent-teal-600"
                />
                <span>Include top comment replies</span>
              </label>
              <span>Works with public video, photo &amp; share links.</span>
            </div>
          </form>

          {/* Recent extractions (only when real saved results exist) */}
          {recentJobs.length > 0 && (
            <details className="mt-3.5 border-t border-slate-100 pt-3">
              <summary className="flex cursor-pointer list-none items-center gap-1.5 text-xs font-medium text-slate-500 hover:text-slate-700 [&::-webkit-details-marker]:hidden">
                <ChevronDown className="h-3.5 w-3.5" aria-hidden="true" />
                Recent extractions
              </summary>
              <div className="mt-2 flex flex-wrap gap-1.5">
                {recentJobs.map((recent) => {
                  const isCurrent = job?.id === recent.id;
                  const label = recent.videoAuthor
                    ? `@${recent.videoAuthor}`
                    : recent.videoId
                      ? `Video ${recent.videoId.slice(-6)}`
                      : "Video";
                  return (
                    <button
                      key={recent.id}
                      type="button"
                      disabled={isBusy || isCurrent || isDownloading}
                      onClick={() => void handleLoadRecentJob(recent.id)}
                      className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs tabular-nums transition-colors ${
                        isCurrent
                          ? "border-teal-600 bg-teal-600 text-white"
                          : "border-slate-200 bg-slate-50 text-slate-700 hover:border-teal-200 hover:bg-teal-50"
                      } disabled:cursor-default disabled:opacity-60`}
                    >
                      <span className="max-w-[140px] truncate">{label}</span>
                      <span className={isCurrent ? "text-teal-100" : "text-slate-400"}>
                        · {recent.stickersFound}
                      </span>
                    </button>
                  );
                })}
              </div>
            </details>
          )}
        </section>

        {/* Loading / Extracting State */}
        {isBusy && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-4 rounded-2xl border border-teal-100 bg-white/90 px-4 py-5 shadow-sm sm:px-5"
          >
            <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-teal-50">
              <Loader2 className="h-6 w-6 animate-spin text-teal-600" aria-hidden="true" />
            </div>
            <div className="min-w-0 flex-1">
              <p className="font-medium text-slate-900">
                {isLoadingJob
                  ? "Loading saved extraction..."
                  : "Extracting stickers from comments..."}
              </p>
              {!isLoadingJob && (
                <p className="mt-0.5 text-sm text-slate-600">
                  Scanning public comments and detecting original sticker &amp; image files.
                </p>
              )}
              <div className="mt-2 flex items-center gap-1.5" aria-hidden="true">
                <span className="loading-dot h-1.5 w-1.5 rounded-full bg-teal-500" />
                <span className="loading-dot h-1.5 w-1.5 rounded-full bg-teal-500" />
                <span className="loading-dot h-1.5 w-1.5 rounded-full bg-teal-500" />
              </div>
            </div>
          </div>
        )}

        {/* Error Alert */}
        {!isBusy && errorState && (
          <div
            role="alert"
            className="flex items-start gap-3 rounded-2xl border border-rose-200 bg-rose-50/80 px-4 py-4 text-sm text-rose-950"
          >
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-rose-600" aria-hidden="true" />
            <div className="min-w-0 flex-1">
              <p className="font-semibold">{getErrorHeading(errorState.code)}</p>
              <p className="mt-0.5 text-rose-800">{errorState.message}</p>
            </div>
          </div>
        )}

        {/* Warning Notice */}
        {!isBusy && job && job.status !== "failed" && job.warningMessage && (
          <div
            role="status"
            className="flex items-start gap-2.5 rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-3.5 text-sm text-amber-950"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
            <p>{job.warningMessage}</p>
          </div>
        )}

        {/* Expired Links Warning */}
        {!isBusy && job && job.hasExpiredUrls && stickers.length > 0 && (
          <div
            role="status"
            className="flex flex-col gap-3 rounded-2xl border border-amber-200 bg-amber-50/80 px-4 py-3.5 text-sm text-amber-950 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600" aria-hidden="true" />
              <p>Some media links from this session have expired.</p>
            </div>
            <button
              type="button"
              onClick={() => void runExtraction(job.canonicalUrl ?? job.inputUrl)}
              className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-amber-300 bg-white px-3 py-2 text-xs font-semibold text-amber-900 transition-colors hover:bg-amber-100 active:scale-[0.98]"
            >
              <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
              Re-extract
            </button>
          </div>
        )}

        {/* Download Status Panel (filename, format, status) */}
        {downloadStatus.phase !== "idle" && (
          <div
            role={downloadStatus.phase === "error" ? "alert" : "status"}
            aria-live="polite"
            className={`flex items-start justify-between gap-3 rounded-2xl border px-4 py-4 shadow-sm ${
              downloadStatus.phase === "error"
                ? "border-rose-200 bg-rose-50/80 text-rose-950"
                : downloadStatus.phase === "started"
                  ? "border-emerald-200 bg-emerald-50/80 text-emerald-950"
                  : "border-teal-200 bg-teal-50/70 text-teal-950"
            }`}
          >
            <div className="flex min-w-0 flex-1 items-start gap-3">
              <div className="mt-0.5 shrink-0">
                {downloadStatus.phase === "error" ? (
                  <AlertCircle className="h-5 w-5 text-rose-600" aria-hidden="true" />
                ) : downloadStatus.phase === "started" ? (
                  <CheckCircle2 className="h-5 w-5 text-emerald-600" aria-hidden="true" />
                ) : (
                  <Loader2 className="h-5 w-5 animate-spin text-teal-600" aria-hidden="true" />
                )}
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm font-semibold">
                  {downloadStatus.message || "Preparing download..."}
                </p>

                {(downloadStatus.filename || downloadStatus.format) && (
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 text-xs">
                    {downloadStatus.filename && (
                      <span className="inline-flex max-w-full items-center gap-1.5 rounded-lg bg-white/70 px-2 py-1 font-medium text-slate-800 ring-1 ring-black/5">
                        <FileArchive className="h-3.5 w-3.5 text-slate-500" aria-hidden="true" />
                        <span className="truncate" title={downloadStatus.filename}>
                          {downloadStatus.filename}
                        </span>
                      </span>
                    )}
                    {downloadStatus.format && (
                      <span className="rounded-lg bg-white/70 px-2 py-1 font-semibold text-slate-700 ring-1 ring-black/5">
                        {downloadStatus.format}
                      </span>
                    )}
                    {downloadStatus.mode === "zip" && downloadStatus.itemCount > 1 && (
                      <span className="text-slate-600 tabular-nums">
                        {downloadStatus.itemCount} items
                      </span>
                    )}
                  </div>
                )}

                {downloadStatus.details && (
                  <p className="mt-1.5 text-xs leading-relaxed opacity-90">
                    {downloadStatus.details}
                  </p>
                )}
              </div>
            </div>

            {downloadStatus.phase !== "starting" && (
              <button
                type="button"
                onClick={dismissDownloadStatus}
                aria-label="Dismiss download status"
                className="shrink-0 rounded-lg p-1.5 opacity-70 transition-opacity hover:bg-black/5 hover:opacity-100"
              >
                <X className="h-4 w-4" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {/* Empty Result State */}
        {!isBusy && job && job.status !== "failed" && stickers.length === 0 && (
          <section className="rounded-2xl border border-slate-200/80 bg-white/90 px-6 py-12 text-center shadow-sm">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-100">
              <Info className="h-5 w-5 text-slate-500" aria-hidden="true" />
            </div>
            <h2 className="text-base font-semibold text-slate-900">
              No stickers or comment images found
            </h2>
            <p className="mx-auto mt-1.5 max-w-md text-sm leading-relaxed text-slate-600">
              {job.commentsScanned === 0
                ? "This video currently has no publicly accessible comments to inspect."
                : `Scanned ${job.commentsScanned.toLocaleString()} comments${
                    job.repliesScanned > 0
                      ? ` and ${job.repliesScanned.toLocaleString()} replies`
                      : ""
                  }, but none contained accessible stickers or image attachments.`}
            </p>
            {job.hasMore && (
              <div className="mt-5">
                <button
                  type="button"
                  onClick={() => void handleScanMore()}
                  disabled={isLoadingMore || isDownloading}
                  className="inline-flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-sm font-medium text-slate-800 shadow-sm transition-all hover:bg-slate-50 active:scale-[0.98] disabled:opacity-60"
                >
                  {isLoadingMore && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                  {isLoadingMore ? "Scanning..." : "Scan More Comments"}
                </button>
              </div>
            )}
            {loadMoreNotice && (
              <p className="mt-3 text-xs text-slate-500">{loadMoreNotice}</p>
            )}
          </section>
        )}

        {/* Results Gallery & Controls */}
        {!isBusy && job && stickers.length > 0 && (
          <section aria-label="Extracted stickers gallery" className="space-y-3.5 sm:space-y-4">
            {/* Summary */}
            <div className="flex flex-col gap-2 sm:flex-row sm:items-end sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-slate-900 tabular-nums sm:text-base">
                  {stickers.length.toLocaleString()} {stickers.length === 1 ? "item" : "items"} found
                </p>
                <p className="truncate text-xs text-slate-500 tabular-nums sm:text-sm">
                  {job.videoAuthor ? `@${job.videoAuthor} · ` : ""}
                  {job.commentsScanned.toLocaleString()} comments scanned
                  {job.repliesScanned > 0
                    ? ` · ${job.repliesScanned.toLocaleString()} replies`
                    : ""}
                  {showFilterTabs
                    ? ` · ${stickerCount} stickers, ${imageCount} images`
                    : ""}
                </p>
              </div>

              {showFilterTabs && (
                <div
                  role="tablist"
                  aria-label="Filter media type"
                  className="inline-flex self-start rounded-xl border border-slate-200 bg-white p-1 text-xs shadow-sm sm:self-auto"
                >
                  {(
                    [
                      ["all", `All (${stickers.length})`],
                      ["stickers", `Stickers (${stickerCount})`],
                      ["images", `Images (${imageCount})`],
                    ] as const
                  ).map(([key, label]) => (
                    <button
                      key={key}
                      type="button"
                      role="tab"
                      aria-selected={filter === key}
                      onClick={() => setFilter(key)}
                      className={`rounded-lg px-3 py-1.5 font-medium tabular-nums transition-colors ${
                        filter === key
                          ? "bg-teal-600 text-white shadow-sm"
                          : "text-slate-600 hover:text-slate-900"
                      }`}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Sticky Selection & Download Toolbar */}
            <div className="sticky top-2 z-20 flex flex-col gap-3 rounded-2xl border border-slate-200/80 bg-white/95 p-3 shadow-sm backdrop-blur-md sm:flex-row sm:items-center sm:justify-between sm:p-3.5">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleSelectAll}
                  disabled={allVisibleSelected || isDownloading}
                  className="inline-flex h-10 items-center justify-center rounded-xl border border-slate-200 bg-white px-3.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 sm:text-sm"
                >
                  Select All
                </button>
                <button
                  type="button"
                  onClick={handleDeselectAll}
                  disabled={selectedCount === 0 || isDownloading}
                  className="inline-flex h-10 items-center justify-center rounded-xl border border-slate-200 bg-white px-3.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-45 sm:text-sm"
                >
                  Deselect All
                </button>
                <span
                  className="inline-flex items-center gap-1.5 rounded-lg bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-600 tabular-nums"
                  aria-live="polite"
                >
                  {selectedCount > 0 ? (
                    <CheckCircle2 className="h-3.5 w-3.5 text-teal-600" aria-hidden="true" />
                  ) : null}
                  {selectedCount.toLocaleString()} selected
                  {selectedCount > 1 && !exceedsBatchLimit ? " · ZIP" : ""}
                </span>
              </div>

              <button
                type="button"
                onClick={handleDownloadSelected}
                disabled={selectedCount === 0 || isDownloading || exceedsBatchLimit}
                className="inline-flex h-11 w-full items-center justify-center gap-2 rounded-xl bg-teal-600 px-5 text-sm font-semibold text-white shadow-sm transition-all hover:bg-teal-700 hover:shadow active:scale-[0.98] focus:outline-none focus-visible:ring-4 focus-visible:ring-teal-500/30 disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600 sm:w-auto"
              >
                {isDownloading ? (
                  <>
                    <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
                    Starting download...
                  </>
                ) : (
                  <>
                    {selectedCount > 1 ? (
                      <Archive className="h-4 w-4" aria-hidden="true" />
                    ) : (
                      <Download className="h-4 w-4" aria-hidden="true" />
                    )}
                    <span>
                      Download Selected{selectedCount > 0 ? ` (${selectedCount})` : ""}
                    </span>
                  </>
                )}
              </button>
            </div>

            {exceedsBatchLimit && (
              <p className="rounded-xl border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                You can download up to {MAX_DOWNLOAD_BATCH} items in one ZIP. Please deselect{" "}
                {selectedCount - MAX_DOWNLOAD_BATCH} item
                {selectedCount - MAX_DOWNLOAD_BATCH === 1 ? "" : "s"}.
              </p>
            )}

            {/* Thumbnail Grid */}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-3.5 md:grid-cols-4 lg:grid-cols-5">
              {visibleStickers.map((sticker, idx) => (
                <StickerCard
                  key={sticker.id}
                  sticker={sticker}
                  index={idx}
                  selected={selectedIds.has(sticker.id)}
                  failedLastDownload={failedDownloadIds.has(sticker.id)}
                  onToggle={handleToggleSticker}
                  onPreview={setPreviewSticker}
                />
              ))}
            </div>

            {/* Scan More */}
            {(job.hasMore || loadMoreNotice) && (
              <div className="flex flex-col items-center gap-2 pt-2">
                {loadMoreNotice && (
                  <p className="text-center text-xs text-slate-600 sm:text-sm" role="status">
                    {loadMoreNotice}
                  </p>
                )}
                {job.hasMore && (
                  <button
                    type="button"
                    onClick={() => void handleScanMore()}
                    disabled={isLoadingMore || isDownloading}
                    className="inline-flex h-11 items-center gap-2 rounded-xl border border-slate-200 bg-white px-5 text-sm font-medium text-slate-800 shadow-sm transition-all hover:bg-slate-50 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {isLoadingMore && <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />}
                    {isLoadingMore ? "Scanning more comments..." : "Scan More Comments"}
                  </button>
                )}
              </div>
            )}
          </section>
        )}
      </main>

      {/* Footer */}
      <footer className="mt-10 border-t border-slate-200/70 pt-5 text-center text-xs leading-relaxed text-slate-500 sm:mt-14">
        Only publicly accessible TikTok comment media is extracted. No login required. Original
        formats and quality are preserved whenever possible.
      </footer>

      {/* Preview Modal */}
      {previewSticker && (
        <StickerPreviewModal
          sticker={previewSticker}
          selected={selectedIds.has(previewSticker.id)}
          isDownloading={isDownloading}
          onToggleSelect={handleToggleSticker}
          onDownload={handleDownloadSingle}
          onClose={() => setPreviewSticker(null)}
        />
      )}
    </div>
  );
}
