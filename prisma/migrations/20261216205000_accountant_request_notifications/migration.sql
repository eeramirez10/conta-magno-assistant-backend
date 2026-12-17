CREATE TYPE "QueuedWhatsAppNotificationKind" AS ENUM ('firstMessage', 'accountantRequest');

ALTER TABLE "IncomingMessageNotification"
ADD COLUMN "kind" "QueuedWhatsAppNotificationKind" NOT NULL DEFAULT 'firstMessage';

CREATE UNIQUE INDEX "IncomingMessageNotification_messageId_recipient_kind_key"
ON "IncomingMessageNotification"("messageId", "recipient", "kind");

DROP INDEX "IncomingMessageNotification_messageId_recipient_key";
