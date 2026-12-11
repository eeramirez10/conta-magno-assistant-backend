BEGIN;

CREATE FUNCTION pg_temp.normalized_notification_phone(value text) RETURNS text
LANGUAGE SQL IMMUTABLE AS $$
  SELECT regexp_replace(regexp_replace(regexp_replace(value, '[^0-9]', '', 'g'), '^00', ''), '^521([0-9]{10})$', '52\1')
$$;

ALTER TABLE "IncomingNotificationSettings"
  ADD COLUMN "recipientPreferences" JSONB NOT NULL DEFAULT '[]',
  ADD COLUMN "ownerRecipientImported" BOOLEAN NOT NULL DEFAULT false;

UPDATE "IncomingNotificationSettings" AS settings
SET "recipientPreferences" = COALESCE((
  SELECT jsonb_agg(jsonb_build_object('phone', phone, 'firstMessage', true, 'newProspect', false) ORDER BY position)
  FROM (
    SELECT pg_temp.normalized_notification_phone(value) AS phone, min(position) AS position
    FROM unnest(settings.recipients) WITH ORDINALITY AS legacy(value, position)
    GROUP BY 1
  ) AS phones
  WHERE phone ~ '^[1-9][0-9]{7,14}$'
), '[]');

ALTER TABLE "IncomingNotificationSettings" DROP COLUMN "recipients";

ALTER TABLE "NotificationEvent" ADD COLUMN "recipient" TEXT;
WITH legacy AS (
  SELECT id, "inquiryId", "createdAt", pg_temp.normalized_notification_phone(payload->>'to') AS recipient
  FROM "NotificationEvent"
  WHERE "eventType" = 'OWNER_LEAD_TEMPLATE_SENT' AND channel = 'WHATSAPP'
), first_delivery AS (
  SELECT DISTINCT ON ("inquiryId", recipient) id, recipient
  FROM legacy
  WHERE recipient ~ '^[1-9][0-9]{7,14}$'
  ORDER BY "inquiryId", recipient, "createdAt", id
)
UPDATE "NotificationEvent" AS event SET recipient = first_delivery.recipient
FROM first_delivery WHERE event.id = first_delivery.id;

CREATE UNIQUE INDEX "NotificationEvent_inquiryId_eventType_channel_recipient_key"
  ON "NotificationEvent"("inquiryId", "eventType", channel, recipient);

ALTER TABLE "IncomingMessageNotification" ADD COLUMN "senderName" TEXT;
-- An existing PENDING row was already claimed by the previous sender.
UPDATE "IncomingMessageNotification" SET status = 'SENDING' WHERE status = 'PENDING';
CREATE INDEX "IncomingMessageNotification_status_createdAt_idx" ON "IncomingMessageNotification"(status, "createdAt");

COMMIT;
