-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "Channel" AS ENUM ('EMAIL', 'SMS', 'PUSH');

-- CreateEnum
CREATE TYPE "Priority" AS ENUM ('HIGH', 'NORMAL', 'BULK');

-- CreateEnum
CREATE TYPE "NotificationStatus" AS ENUM ('ACCEPTED', 'SCHEDULED', 'QUEUED', 'PROCESSING', 'SENT', 'DELIVERED', 'RETRY_SCHEDULED', 'FAILED', 'CANCELLED');

-- CreateEnum
CREATE TYPE "AttemptOutcome" AS ENUM ('SENT', 'TRANSIENT_ERROR', 'PERMANENT_ERROR', 'UNKNOWN');

-- CreateTable
CREATE TABLE "tenants" (
    "id" VARCHAR(64) NOT NULL,
    "rate_per_minute" INTEGER,
    "daily_quota" INTEGER,
    "max_in_flight" INTEGER,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "tenants_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "templates" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "name" VARCHAR(120) NOT NULL,
    "channel" "Channel" NOT NULL,
    "subject" VARCHAR(300),
    "body" TEXT NOT NULL,
    "version" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "templates_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notifications" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "batch_id" UUID,
    "channel" "Channel" NOT NULL,
    "priority" "Priority" NOT NULL DEFAULT 'NORMAL',
    "status" "NotificationStatus" NOT NULL,
    "recipient" VARCHAR(512) NOT NULL,
    "subject" VARCHAR(300),
    "body" TEXT NOT NULL,
    "data" JSONB,
    "template_id" UUID,
    "template_version" INTEGER,
    "correlation_id" VARCHAR(128) NOT NULL,
    "traceparent" VARCHAR(64),
    "created_by" VARCHAR(255) NOT NULL,
    "scheduled_at" TIMESTAMPTZ(3),
    "due_at" TIMESTAMPTZ(3),
    "expires_at" TIMESTAMPTZ(3),
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "max_attempts" INTEGER NOT NULL,
    "lease_until" TIMESTAMPTZ(3),
    "next_attempt_at" TIMESTAMPTZ(3),
    "last_error_code" VARCHAR(64),
    "last_error_message" VARCHAR(500),
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMPTZ(3) NOT NULL,
    "sent_at" TIMESTAMPTZ(3),
    "delivered_at" TIMESTAMPTZ(3),

    CONSTRAINT "notifications_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "delivery_attempts" (
    "id" UUID NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "notification_id" UUID NOT NULL,
    "attempt" INTEGER NOT NULL,
    "provider" VARCHAR(64),
    "provider_message_id" VARCHAR(255),
    "outcome" "AttemptOutcome" NOT NULL,
    "error_code" VARCHAR(64),
    "error_message" VARCHAR(500),
    "duration_ms" INTEGER NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "delivery_attempts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "status_changes" (
    "id" BIGSERIAL NOT NULL,
    "tenant_id" VARCHAR(64) NOT NULL,
    "notification_id" UUID NOT NULL,
    "status" "NotificationStatus" NOT NULL,
    "detail" VARCHAR(500),
    "occurred_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "status_changes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "idempotency_records" (
    "tenant_id" VARCHAR(64) NOT NULL,
    "operation" VARCHAR(64) NOT NULL,
    "key" VARCHAR(128) NOT NULL,
    "request_hash" CHAR(64) NOT NULL,
    "response" JSONB NOT NULL,
    "expires_at" TIMESTAMPTZ(3) NOT NULL,

    CONSTRAINT "idempotency_records_pkey" PRIMARY KEY ("tenant_id","operation","key")
);

-- CreateTable
CREATE TABLE "outbox_events" (
    "seq" BIGSERIAL NOT NULL,
    "event_id" UUID NOT NULL,
    "routing_key" VARCHAR(255) NOT NULL,
    "envelope" JSONB NOT NULL,
    "created_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "published_at" TIMESTAMPTZ(3),

    CONSTRAINT "outbox_events_pkey" PRIMARY KEY ("seq")
);

-- CreateTable
CREATE TABLE "processed_events" (
    "consumer" VARCHAR(64) NOT NULL,
    "event_id" UUID NOT NULL,
    "processed_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "processed_events_pkey" PRIMARY KEY ("consumer","event_id")
);

-- CreateTable
CREATE TABLE "webhook_receipts" (
    "id" UUID NOT NULL,
    "provider" VARCHAR(64) NOT NULL,
    "provider_event_id" VARCHAR(255) NOT NULL,
    "provider_message_id" VARCHAR(255) NOT NULL,
    "outcome" VARCHAR(16) NOT NULL,
    "error_code" VARCHAR(64),
    "occurred_at" TIMESTAMPTZ(3) NOT NULL,
    "received_at" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "applied_at" TIMESTAMPTZ(3),

    CONSTRAINT "webhook_receipts_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "daily_stats" (
    "tenant_id" VARCHAR(64) NOT NULL,
    "day" DATE NOT NULL,
    "channel" "Channel" NOT NULL,
    "metric" VARCHAR(32) NOT NULL,
    "count" BIGINT NOT NULL DEFAULT 0,

    CONSTRAINT "daily_stats_pkey" PRIMARY KEY ("tenant_id","day","channel","metric")
);

-- CreateIndex
CREATE UNIQUE INDEX "templates_tenant_id_name_channel_key" ON "templates"("tenant_id", "name", "channel");

-- CreateIndex
CREATE INDEX "notifications_tenant_id_status_priority_due_at_idx" ON "notifications"("tenant_id", "status", "priority", "due_at");

-- CreateIndex
CREATE INDEX "notifications_tenant_id_created_at_id_idx" ON "notifications"("tenant_id", "created_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "notifications_tenant_id_batch_id_idx" ON "notifications"("tenant_id", "batch_id");

-- CreateIndex
CREATE INDEX "notifications_status_updated_at_idx" ON "notifications"("status", "updated_at");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_attempts_notification_id_attempt_key" ON "delivery_attempts"("notification_id", "attempt");

-- CreateIndex
CREATE UNIQUE INDEX "delivery_attempts_provider_provider_message_id_key" ON "delivery_attempts"("provider", "provider_message_id");

-- CreateIndex
CREATE INDEX "status_changes_notification_id_id_idx" ON "status_changes"("notification_id", "id");

-- CreateIndex
CREATE INDEX "idempotency_records_expires_at_idx" ON "idempotency_records"("expires_at");

-- CreateIndex
CREATE UNIQUE INDEX "outbox_events_event_id_key" ON "outbox_events"("event_id");

-- CreateIndex
CREATE INDEX "outbox_events_published_at_seq_idx" ON "outbox_events"("published_at", "seq");

-- CreateIndex
CREATE INDEX "processed_events_processed_at_idx" ON "processed_events"("processed_at");

-- CreateIndex
CREATE INDEX "webhook_receipts_provider_provider_message_id_idx" ON "webhook_receipts"("provider", "provider_message_id");

-- CreateIndex
CREATE INDEX "webhook_receipts_applied_at_received_at_idx" ON "webhook_receipts"("applied_at", "received_at");

-- CreateIndex
CREATE UNIQUE INDEX "webhook_receipts_provider_provider_event_id_key" ON "webhook_receipts"("provider", "provider_event_id");

-- AddForeignKey
ALTER TABLE "delivery_attempts" ADD CONSTRAINT "delivery_attempts_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "status_changes" ADD CONSTRAINT "status_changes_notification_id_fkey" FOREIGN KEY ("notification_id") REFERENCES "notifications"("id") ON DELETE CASCADE ON UPDATE CASCADE;

