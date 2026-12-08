import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  ExtractionFailureError,
  extractStickersFromUrl,
} from "@/lib/tiktok/extractor";
import type { ExtractErrorResponse, ExtractSuccessResponse } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const extractBodySchema = z.object({
  url: z.string().trim().min(1, "Please paste a TikTok video URL.").max(2048, "URL is too long."),
  includeReplies: z.boolean().optional().default(true),
});

export async function POST(request: Request) {
  const clientIp = getClientIp(request);
  const rate = checkRateLimit(`extract:${clientIp}`);
  if (!rate.allowed) {
    const body: ExtractErrorResponse = {
      ok: false,
      errorCode: "RATE_LIMITED",
      error: `Too many extraction requests. Please wait ${rate.retryAfterSeconds} seconds before trying again.`,
    };
    return NextResponse.json(body, {
      status: 429,
      headers: { "Retry-After": String(rate.retryAfterSeconds) },
    });
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    const body: ExtractErrorResponse = {
      ok: false,
      errorCode: "INVALID_URL",
      error: "Request body must be valid JSON containing a TikTok video URL.",
    };
    return NextResponse.json(body, { status: 400 });
  }

  const parsed = extractBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    const message = parsed.error.issues[0]?.message ?? "Please paste a valid TikTok video URL.";
    const body: ExtractErrorResponse = {
      ok: false,
      errorCode: "INVALID_URL",
      error: message,
    };
    return NextResponse.json(body, { status: 400 });
  }

  try {
    const result = await extractStickersFromUrl(parsed.data.url, {
      includeReplies: parsed.data.includeReplies,
    });
    const body: ExtractSuccessResponse = {
      ok: true,
      job: result.job,
      stickers: result.stickers,
    };
    return NextResponse.json(body, { status: 200 });
  } catch (err) {
    if (err instanceof ExtractionFailureError) {
      const body: ExtractErrorResponse = {
        ok: false,
        errorCode: err.code,
        error: err.message,
        job: err.job,
      };
      return NextResponse.json(body, { status: err.httpStatus });
    }

    console.error("[POST /api/extract] Unexpected error:", err);
    const body: ExtractErrorResponse = {
      ok: false,
      errorCode: "INTERNAL_ERROR",
      error: "An unexpected server error occurred while extracting stickers. Please try again.",
    };
    return NextResponse.json(body, { status: 500 });
  }
}
