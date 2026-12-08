"use client";

import { Check, ImageOff, Maximize2 } from "lucide-react";
import { useState } from "react";
import type { ExtractedStickerDTO } from "@/lib/types";

interface StickerCardProps {
  sticker: ExtractedStickerDTO;
  index: number;
  selected: boolean;
  failedLastDownload: boolean;
  onToggle: (id: string) => void;
  onPreview: (sticker: ExtractedStickerDTO) => void;
}

function formatCompactSize(bytes: number | null): string | null {
  if (bytes === null || !Number.isFinite(bytes) || bytes <= 0) return null;
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function StickerCard({
  sticker,
  index,
  selected,
  failedLastDownload,
  onToggle,
  onPreview,
}: StickerCardProps) {
  const [loaded, setLoaded] = useState(false);
  const [errored, setErrored] = useState(false);

  const checkboxId = `sticker-select-${sticker.id}`;
  const kindLabel = sticker.mediaType === "image" ? "Image" : "Sticker";
  const sizeLabel = formatCompactSize(sticker.fileSizeBytes);
  const altText = sticker.authorUsername
    ? `${kindLabel} ${index + 1} posted by @${sticker.authorUsername}`
    : `${kindLabel} ${index + 1} from video comment`;

  return (
    <article
      className={`group relative flex flex-col overflow-hidden rounded-2xl border bg-white transition-all duration-200 ${
        selected
          ? "border-teal-500 ring-2 ring-teal-500/20 shadow-sm"
          : failedLastDownload
            ? "border-amber-400"
            : "border-slate-200/80 hover:-translate-y-0.5 hover:border-teal-200 hover:shadow-md"
      }`}
    >
      {/* Thumbnail surface (clicking toggles selection via label) */}
      <label
        htmlFor={checkboxId}
        className="sticker-checkerboard relative block aspect-square w-full cursor-pointer select-none overflow-hidden"
      >
        <input
          id={checkboxId}
          type="checkbox"
          checked={selected}
          onChange={() => onToggle(sticker.id)}
          aria-label={`Select ${altText}`}
          className="peer sr-only"
        />

        {/* Clear selection indicator */}
        <span
          className={`pointer-events-none absolute top-2.5 left-2.5 z-10 flex h-7 w-7 items-center justify-center rounded-full border-2 transition-all duration-150 ${
            selected
              ? "border-teal-600 bg-teal-600 text-white shadow-sm scale-100"
              : "border-white/90 bg-white/70 text-transparent shadow-xs group-hover:bg-white/90"
          }`}
          aria-hidden="true"
        >
          <Check className="h-4 w-4" strokeWidth={3} />
        </span>

        {sticker.isAnimated && (
          <span
            className="pointer-events-none absolute top-2.5 right-2.5 z-10 rounded-full bg-slate-900/75 px-2 py-0.5 text-[10px] font-semibold tracking-wide text-white uppercase"
            title="Animated media"
          >
            Anim
          </span>
        )}

        {!loaded && !errored && (
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            <span className="h-6 w-6 animate-spin rounded-full border-2 border-slate-200 border-t-teal-500" />
          </div>
        )}

        {errored ? (
          <div className="flex h-full w-full flex-col items-center justify-center gap-1.5 bg-slate-50 px-3 text-center">
            <ImageOff className="h-5 w-5 text-slate-400" aria-hidden="true" />
            <span className="text-[11px] leading-tight text-slate-500">
              Preview unavailable
            </span>
          </div>
        ) : (
          /* eslint-disable-next-line @next/next/no-img-element */
          <img
            src={sticker.previewEndpoint}
            alt={altText}
            loading="lazy"
            decoding="async"
            onLoad={() => setLoaded(true)}
            onError={() => {
              setErrored(true);
              setLoaded(true);
            }}
            className={`h-full w-full object-contain p-3 transition-opacity duration-200 ${
              loaded ? "opacity-100" : "opacity-0"
            }`}
          />
        )}

        {/* Selected tint overlay */}
        <span
          className={`pointer-events-none absolute inset-0 bg-teal-500/0 transition-colors duration-150 ${
            selected ? "bg-teal-500/5" : ""
          }`}
          aria-hidden="true"
        />
      </label>

      {/* Metadata strip */}
      <div className="flex items-center justify-between gap-1.5 border-t border-slate-100 bg-white px-3 py-2 text-[11px] text-slate-600">
        <div className="flex min-w-0 items-center gap-1.5 tabular-nums">
          <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 font-semibold text-slate-700">
            {sticker.formatLabel}
          </span>
          <span
            className="truncate text-slate-500"
            title={sticker.authorUsername ? `@${sticker.authorUsername}` : kindLabel}
          >
            {sizeLabel ?? kindLabel}
          </span>
        </div>

        <button
          type="button"
          onClick={() => onPreview(sticker)}
          aria-label={`Inspect ${altText}`}
          title="View details"
          className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-slate-400 transition-colors hover:bg-teal-50 hover:text-teal-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-teal-500"
        >
          <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
        </button>
      </div>
    </article>
  );
}
