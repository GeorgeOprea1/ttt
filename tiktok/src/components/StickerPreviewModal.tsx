"use client";

import { Check, Download, ImageOff, Loader2, X } from "lucide-react";
import { useEffect, useState } from "react";
import type { ExtractedStickerDTO } from "@/lib/types";

interface StickerPreviewModalProps {
  sticker: ExtractedStickerDTO;
  selected: boolean;
  isDownloading?: boolean;
  onToggleSelect: (id: string) => void;
  onDownload: (sticker: ExtractedStickerDTO) => void;
  onClose: () => void;
}

function formatFileSize(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function StickerPreviewModal({
  sticker,
  selected,
  isDownloading = false,
  onToggleSelect,
  onDownload,
  onClose,
}: StickerPreviewModalProps) {
  const [errored, setErrored] = useState(false);

  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") {
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  const kindLabel =
    sticker.mediaType === "image"
      ? "Comment Image"
      : sticker.isAnimated
        ? "Animated Sticker"
        : "Comment Sticker";
  const sizeText = formatFileSize(sticker.fileSizeBytes);
  const dimensionsText =
    sticker.width && sticker.height ? `${sticker.width} × ${sticker.height} px` : null;

  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-slate-950/50 p-0 backdrop-blur-[2px] sm:items-center sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label={kindLabel}
      onClick={onClose}
    >
      <div
        className="flex max-h-[92vh] w-full max-w-lg flex-col overflow-hidden rounded-t-3xl border border-slate-200 bg-white shadow-2xl sm:rounded-3xl"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3 sm:px-5">
          <div className="min-w-0">
            <h2 className="truncate text-sm font-semibold text-slate-900">{kindLabel}</h2>
            <p className="truncate text-xs text-slate-500">
              {sticker.authorUsername ? `@${sticker.authorUsername}` : "From video comments"}
              {sticker.isReply ? " · reply" : ""}
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Close preview"
            className="inline-flex h-9 w-9 items-center justify-center rounded-xl text-slate-500 transition-colors hover:bg-slate-100 hover:text-slate-900 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </button>
        </div>

        <div className="sticker-checkerboard flex max-h-[55vh] min-h-[240px] items-center justify-center overflow-auto p-4 sm:p-5">
          {errored ? (
            <div className="flex flex-col items-center gap-2 text-center text-slate-500">
              <ImageOff className="h-6 w-6 text-slate-400" aria-hidden="true" />
              <p className="text-sm">Preview could not be loaded.</p>
            </div>
          ) : (
            /* eslint-disable-next-line @next/next/no-img-element */
            <img
              src={sticker.fullPreviewEndpoint}
              alt={kindLabel}
              onError={() => setErrored(true)}
              className="max-h-[50vh] max-w-full object-contain"
            />
          )}
        </div>

        <div className="space-y-3 border-t border-slate-100 bg-white px-4 py-4 sm:px-5">
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-600 tabular-nums">
            <span className="rounded-full bg-teal-50 px-2.5 py-1 font-semibold text-teal-700">
              {sticker.formatLabel}
            </span>
            {dimensionsText && <span>{dimensionsText}</span>}
            {sizeText && <span>{sizeText}</span>}
            {sticker.diggCount > 0 && (
              <span>{sticker.diggCount.toLocaleString()} likes</span>
            )}
          </div>

          {(sticker.formatLabel === "HEIC" || sticker.formatLabel === "HEIF") && (
            <p className="rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-600">
              Preview shown as JPEG for browser compatibility. Download preserves the original{" "}
              {sticker.formatLabel} file and quality.
            </p>
          )}

          {sticker.commentSnippet && (
            <p className="line-clamp-2 rounded-xl bg-slate-50 px-3 py-2 text-xs text-slate-700">
              &ldquo;{sticker.commentSnippet}&rdquo;
            </p>
          )}

          <div className="flex flex-col-reverse gap-2 pt-1 sm:flex-row sm:items-center sm:justify-between">
            <button
              type="button"
              onClick={() => onToggleSelect(sticker.id)}
              className={`inline-flex h-11 items-center justify-center gap-2 rounded-xl border px-4 text-sm font-medium transition-all active:scale-[0.98] ${
                selected
                  ? "border-teal-600 bg-teal-50 text-teal-700"
                  : "border-slate-200 bg-white text-slate-700 hover:bg-slate-50"
              }`}
            >
              {selected && <Check className="h-4 w-4" aria-hidden="true" />}
              {selected ? "Selected" : "Select for Download"}
            </button>

            <button
              type="button"
              onClick={() => onDownload(sticker)}
              disabled={isDownloading}
              className="inline-flex h-11 items-center justify-center gap-2 rounded-xl bg-teal-600 px-5 text-sm font-semibold text-white shadow-sm transition-all hover:bg-teal-700 active:scale-[0.98] disabled:cursor-not-allowed disabled:bg-slate-300 disabled:text-slate-600"
            >
              {isDownloading ? (
                <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
              ) : (
                <Download className="h-4 w-4" aria-hidden="true" />
              )}
              {isDownloading ? "Downloading..." : "Download Original"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
