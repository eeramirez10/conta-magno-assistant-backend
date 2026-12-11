import { Message } from "../../domain/entities/Message.js";
import { IMessageRepository } from "../../domain/repositories/IMessageRepository.js";
import { prisma } from "../database/prisma.js";
import { lockIncomingNotificationCycle, reserveIncomingNotifications } from "./PrismaIncomingNotificationRepository.js";

function mapMessage(row: {
  id: string;
  conversationId: string;
  direction: string;
  providerMessageId: string | null;
  text: string;
  rawPayload: unknown;
  createdAt: Date;
  openAiSyncedAt: Date | null;
  attachments?: Array<{id:string;name:string;mime:string;size:number;status:string;transcript:string|null;error:string|null}>;
}): Message {
  return new Message(
    row.id,
    row.conversationId,
    row.direction as Message["direction"],
    row.providerMessageId,
    row.text,
    row.rawPayload,
    row.createdAt,
    row.openAiSyncedAt,
    row.attachments?.map(({id,name,mime,size,status,transcript,error})=>({id,name,mime,size,status,transcript,error})) ?? []
  );
}

export class PrismaMessageRepository implements IMessageRepository {
  public async create(payload: {
    conversationId: string;
    direction: "IN" | "OUT";
    providerMessageId?: string | null;
    text: string;
    rawPayload: unknown;
    openAiSyncedAt?: Date;
  }): Promise<Message> {
    const row = await prisma.$transaction(async (transaction) => {
      const contact = payload.direction === "IN" ? (await transaction.conversation.findUniqueOrThrow({
        where: { id: payload.conversationId }, select: { contact: { select: { id: true, waId: true, fullName: true } } }
      })).contact : null;
      const cycle = contact ? await lockIncomingNotificationCycle(transaction, contact.id) : null;
      const createdMessage = await transaction.message.create({
        data: {
          conversationId: payload.conversationId,
          direction: payload.direction,
          providerMessageId: payload.providerMessageId ?? null,
          text: payload.text,
          openAiSyncedAt: payload.openAiSyncedAt,
          incomingNotificationCycle: cycle,
          rawPayload: payload.rawPayload as object
        }
      });

      if (contact) {
        const profileName = (payload.rawPayload as { ProfileName?: unknown } | null)?.ProfileName;
        await reserveIncomingNotifications(transaction, createdMessage, contact, typeof profileName === "string" ? profileName : contact.fullName, false);
      }

      await transaction.conversation.update({
        where: { id: payload.conversationId },
        data: { updatedAt: createdMessage.createdAt }
      });

      return createdMessage;
    });

    return mapMessage(row);
  }

  public async markOpenAiSynced(messageIds: string[], at: Date): Promise<void> {
    await prisma.message.updateMany({ where: { id: { in: messageIds } }, data: { openAiSyncedAt: at } });
  }

  public async findByProviderMessageId(providerMessageId: string): Promise<Message | null> {
    const row = await prisma.message.findUnique({
      where: { providerMessageId }
    });

    return row ? mapMessage(row) : null;
  }

  public async listByConversationId(conversationId: string): Promise<Message[]> {
    const rows = await prisma.message.findMany({
      where: { conversationId },
      include: {attachments:true},
      orderBy: [{ createdAt: "asc" }, { id: "asc" }]
    });

    return rows.map(mapMessage);
  }
}
