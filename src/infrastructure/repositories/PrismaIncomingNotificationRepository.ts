import { Prisma } from "@prisma/client";
import { normalizeNotificationPhone, validNotificationPhone } from "../../application/dtos/request/notifications/IncomingNotificationSettingsRequestDTO.js";
import { IIncomingNotificationRepository, IncomingNotificationSettings, NotificationRecipient, PendingIncomingNotification } from "../../domain/repositories/IIncomingNotificationRepository.js";
import { Env } from "../config/env.js";
import { prisma } from "../database/prisma.js";

const settingsId = "incoming-whatsapp";
const settingsWhere = { id: settingsId };
const recipientsFrom = (value: Prisma.JsonValue | undefined) => (value ?? []) as NotificationRecipient[];

// Serialize message ingestion with qualification's cycle reset for this contact.
export async function lockIncomingNotificationCycle(tx: Prisma.TransactionClient, contactId: string): Promise<number> {
  const [contact] = await tx.$queryRaw<Array<{ incomingNotificationCycle: number }>>`
    SELECT "incomingNotificationCycle" FROM "Contact" WHERE id = ${contactId} FOR NO KEY UPDATE
  `;
  if (!contact) throw new Error("Contacto no encontrado");
  return contact.incomingNotificationCycle;
}

export async function reserveIncomingNotifications(
  tx: Prisma.TransactionClient,
  message: { id: string; incomingNotificationCycle: number | null },
  contact: { id: string; waId: string },
  senderName: string,
  waitForModeration: boolean
): Promise<void> {
  const cycle = message.incomingNotificationCycle;
  if (cycle === null) return;

  const settings = await tx.incomingNotificationSettings.findUnique({ where: settingsWhere });
  const sender = normalizeNotificationPhone(contact.waId);
  const recipients = recipientsFrom(settings?.recipientPreferences).filter(item => item.firstMessage && item.phone !== sender);
  if (!recipients.length) return;

  const claimed = await tx.contact.updateMany({
    where: { id: contact.id, incomingNotificationCycle: cycle, incomingNotificationClaimedCycle: { not: cycle } },
    data: { incomingNotificationClaimedCycle: cycle }
  });
  if (!claimed.count) return;

  await tx.incomingMessageNotification.createMany({
    data: recipients.map(({ phone }) => ({
      messageId: message.id,
      recipient: phone,
      senderName,
      status: waitForModeration ? "WAITING" : "PENDING"
    }))
  });
}

export class PrismaIncomingNotificationRepository implements IIncomingNotificationRepository {
  constructor(private readonly legacyOwnerRecipient = Env.adminWhatsAppTo) {}

  public async getSettings(): Promise<IncomingNotificationSettings> {
    let row = await prisma.incomingNotificationSettings.findUnique({ where: settingsWhere });
    if (!row?.ownerRecipientImported) {
      row = await prisma.$transaction(async tx => {
        await tx.incomingNotificationSettings.createMany({ data: settingsWhere, skipDuplicates: true });
        const claimed = await tx.incomingNotificationSettings.updateMany({
          where: { ...settingsWhere, ownerRecipientImported: false },
          data: { ownerRecipientImported: true }
        });
        const current = await tx.incomingNotificationSettings.findUniqueOrThrow({ where: settingsWhere });
        const phone = normalizeNotificationPhone(this.legacyOwnerRecipient);
        if (!claimed.count || !validNotificationPhone(phone)) return current;

        const recipients = recipientsFrom(current.recipientPreferences);
        const existing = recipients.find(item => item.phone === phone);
        if (existing) existing.newProspect = true;
        else recipients.push({ phone, firstMessage: false, newProspect: true });

        return tx.incomingNotificationSettings.update({
          where: settingsWhere,
          data: { recipientPreferences: recipients }
        });
      });
    }
    return { recipients: recipientsFrom(row.recipientPreferences) };
  }

  public async saveSettings(settings: IncomingNotificationSettings): Promise<IncomingNotificationSettings> {
    const data = { recipientPreferences: settings.recipients, ownerRecipientImported: true };
    await prisma.incomingNotificationSettings.upsert({
      where: settingsWhere,
      create: { ...settingsWhere, ...data },
      update: data
    });
    return settings;
  }

  public async listPending(): Promise<PendingIncomingNotification[]> {
    // A terminal chat job can leave a notice waiting if its final update was interrupted.
    await prisma.$executeRaw`
      UPDATE "IncomingMessageNotification" AS notice SET status = 'PENDING'
      FROM "Message" AS message
      JOIN "ChatJob" AS job ON job.id = 'in:' || message."providerMessageId"
      WHERE notice."messageId" = message.id AND notice.status = 'WAITING'
        AND job.status IN ('DONE', 'FAILED', 'CANCELLED')
    `;
    const deliveries = await prisma.incomingMessageNotification.findMany({
      where: { status: "PENDING" },
      orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      take: 20,
      include: { message: { select: { conversation: { select: { contact: { select: { id: true, waId: true, fullName: true } } } } } } }
    });
    return deliveries.map(({ id, recipient, senderName, message }) => {
      const contact = message.conversation.contact;
      return { id, recipient, senderName: senderName || contact.fullName, senderWaId: contact.waId, contactId: contact.id };
    });
  }

  public async claimDelivery(id: string): Promise<boolean> {
    const claimed = await prisma.incomingMessageNotification.updateMany({
      where: { id, status: "PENDING" },
      data: { status: "SENDING" }
    });
    return claimed.count > 0;
  }

  public async getPolicyDecision(waId: string): Promise<string | undefined> {
    const policy = await prisma.numberPolicy.findUnique({ where: { waId }, select: { decision: true } });
    return policy?.decision;
  }

  public async finishDelivery(id: string, result: { status: "SENT"; providerMessageId: string } | { status: "FAILED" | "SKIPPED" }): Promise<void> {
    await prisma.incomingMessageNotification.update({
      where: { id },
      data: result.status === "SENT" ? { ...result, sentAt: new Date() } : result
    });
  }
}
