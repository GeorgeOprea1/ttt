import { asc, desc, eq, gt } from "drizzle-orm";
import { z } from "zod";
import { StickerDownloaderApp } from "@/components/StickerDownloaderApp";
import { db } from "@/db";
import { extractedStickers, extractionJobs } from "@/db/schema";
import { serializeJob, serializeRecentJob, serializeSticker } from "@/lib/serializers";
import type { ExtractedStickerDTO, ExtractionJobDTO, RecentJobDTO } from "@/lib/types";

export const dynamic = "force-dynamic";

const uuidSchema = z.string().uuid();

interface HomePageProps {
  searchParams: Promise<{ job?: string | string[] }>;
}

export default async function HomePage({ searchParams }: HomePageProps) {
  const resolvedParams = await searchParams;
  const rawJobId = Array.isArray(resolvedParams.job)
    ? resolvedParams.job[0]
    : resolvedParams.job;

  let initialJob: ExtractionJobDTO | null = null;
  let initialStickers: ExtractedStickerDTO[] = [];
  let initialRecentJobs: RecentJobDTO[] = [];

  try {
    const recentRows = await db
      .select()
      .from(extractionJobs)
      .where(gt(extractionJobs.stickersFound, 0))
      .orderBy(desc(extractionJobs.createdAt))
      .limit(5);

    initialRecentJobs = recentRows.map(serializeRecentJob);

    if (rawJobId && uuidSchema.safeParse(rawJobId).success) {
      const [jobRow] = await db
        .select()
        .from(extractionJobs)
        .where(eq(extractionJobs.id, rawJobId))
        .limit(1);

      if (jobRow) {
        const stickerRows = await db
          .select()
          .from(extractedStickers)
          .where(eq(extractedStickers.jobId, jobRow.id))
          .orderBy(asc(extractedStickers.sortOrder));

        initialStickers = stickerRows.map(serializeSticker);
        initialJob = serializeJob(jobRow, initialStickers);
      }
    }
  } catch (err) {
    console.error("[HomePage] Could not load initial jobs from database:", err);
  }

  return (
    <StickerDownloaderApp
      initialJob={initialJob}
      initialStickers={initialStickers}
      initialRecentJobs={initialRecentJobs}
    />
  );
}
