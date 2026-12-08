import { NextResponse } from "next/server";
import { z } from "zod";
import { checkRateLimit, getClientIp } from "@/lib/rate-limit";
import {
  ExtractionFailureError,
  extractMoreStickersForJob,
} from "@/lib/tiktok/extractor";
import type { ExtractErrorResponse, ExtractSuccessResponse } from "@/lib/types";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

const uuidSchema = z.string().uuid();

export async function POST(
  request: Request,
  context: { params: Promise<{ id: string }> }
) {
  const { id } = await context.params;
  if (!uuidSchema.safeParse(id).success) {
    const body: ExtractErrorResponse = {
      ok: false,
      errorCode: "INVALID_URL",
      error: "Invalid extraction session ID.",
    };
    return NextResponse.json(body, { status: 400 });
  }

  const clientIp = getClientIp(request);
  const rate = checkRateLimit(`extract:${clientIp}`);
  if (!rate.allowed) {
    const body: ExtractErrorResponse = {
      ok: false,
      errorCode: "RATE_LIMITED",
      error: `Too many extraction requests. Please wait ${rate.retryAfterSeconds} seconds before scanning more comments.`,
    };
    return NextResponse.json(body, {
      status: 429,
      headers: { "Retry-After": String(rate.retryAfterSeconds) },
    });
  }

  try {
    const result = await extractMoreStickersForJob(id);
    const body: ExtractSuccessResponse = {
      ok: true,
      job: result.job,
      stickers: result.stickers,
      newCount: result.newCount,
    };
    return NextResponse.json(body, { status: 200 });
  } catch (err) {
    if (err instanceof ExtractionFailureError) {
      const body: ExtractErrorResponse = {
        ok: false,
        errorCode: err.code,
        error: err.message,
      };
      return NextResponse.json(body, { status: err.httpStatus });
    }

    console.error("[POST /api/jobs/[id]/more] Unexpected error:", err);
    const body: ExtractErrorResponse = {
      ok: false,
      errorCode: "INTERNAL_ERROR",
      error: "An unexpected error occurred while scanning additional comments.",
    };
    return NextResponse.json(body, { status: 500 });
  }
}
