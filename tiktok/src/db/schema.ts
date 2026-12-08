import {
  boolean,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

export const extractionJobs = pgTable(
  "extraction_jobs",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    inputUrl: text("input_url").notNull(),
    canonicalUrl: text("canonical_url"),
    videoId: varchar("video_id", { length: 32 }),
    videoAuthor: text("video_author"),
    videoTitle: text("video_title"),
    status: varchar("status", { length: 32 }).notNull(), // completed | partial | empty | failed
    errorCode: varchar("error_code", { length: 64 }),
    errorMessage: text("error_message"),
    warningMessage: text("warning_message"),
    commentsScanned: integer("comments_scanned").notNull().default(0),
    repliesScanned: integer("replies_scanned").notNull().default(0),
    totalCommentsReported: integer("total_comments_reported"),
    stickersFound: integer("stickers_found").notNull().default(0),
    duplicatesSkipped: integer("duplicates_skipped").notNull().default(0),
    unsupportedSkipped: integer("unsupported_skipped").notNull().default(0),
    nextCursor: integer("next_cursor"),
    hasMore: boolean("has_more").notNull().default(false),
    includeReplies: boolean("include_replies").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("extraction_jobs_created_at_idx").on(table.createdAt),
    index("extraction_jobs_video_id_idx").on(table.videoId),
  ]
);

export const extractedStickers = pgTable(
  "extracted_stickers",
  {
    id: uuid("id").defaultRandom().primaryKey(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => extractionJobs.id, { onDelete: "cascade" }),
    videoId: varchar("video_id", { length: 32 }).notNull(),
    commentId: varchar("comment_id", { length: 32 }).notNull(),
    mediaKey: text("media_key").notNull(),
    mediaType: varchar("media_type", { length: 24 }).notNull(), // sticker | animated_sticker | image
    stickerId: varchar("sticker_id", { length: 64 }),
    originalUrl: text("original_url").notNull(),
    originalFallbackUrls: jsonb("original_fallback_urls").$type<string[]>().notNull().default([]),
    previewUrl: text("preview_url").notNull(),
    previewFallbackUrls: jsonb("preview_fallback_urls").$type<string[]>().notNull().default([]),
    mimeType: varchar("mime_type", { length: 64 }),
    fileExtension: varchar("file_extension", { length: 16 }),
    isAnimated: boolean("is_animated").notNull().default(false),
    width: integer("width"),
    height: integer("height"),
    fileSizeBytes: integer("file_size_bytes"),
    authorUsername: text("author_username"),
    commentSnippet: text("comment_snippet"),
    diggCount: integer("digg_count").notNull().default(0),
    isReply: boolean("is_reply").notNull().default(false),
    urlExpiresAt: timestamp("url_expires_at", { withTimezone: true }),
    sortOrder: integer("sort_order").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (table) => [
    index("extracted_stickers_job_id_idx").on(table.jobId),
    uniqueIndex("extracted_stickers_job_media_key_uidx").on(table.jobId, table.mediaKey),
  ]
);

export type ExtractionJobRow = typeof extractionJobs.$inferSelect;
export type NewExtractionJobRow = typeof extractionJobs.$inferInsert;
export type ExtractedStickerRow = typeof extractedStickers.$inferSelect;
export type NewExtractedStickerRow = typeof extractedStickers.$inferInsert;
