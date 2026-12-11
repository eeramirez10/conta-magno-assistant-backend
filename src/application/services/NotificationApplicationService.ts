import { NotificationEventType } from "../../domain/enums/NotificationEventType.js";
import { INotificationRepository } from "../../domain/repositories/INotificationRepository.js";
import { Env } from "../../infrastructure/config/env.js";
import { EmailClient } from "../../infrastructure/integrations/email/EmailClient.js";
import { TwilioWhatsAppClient } from "../../infrastructure/integrations/whatsapp/twilio/TwilioWhatsAppClient.js";
import { logger } from "../../infrastructure/logging/logger.js";
import { IncomingNotificationApplicationService, QualifiedLeadFields } from "./IncomingNotificationApplicationService.js";

export class NotificationApplicationService {
  constructor(
    private readonly notificationRepository: INotificationRepository,
    private readonly emailClient: EmailClient,
    private readonly twilioClient: TwilioWhatsAppClient,
    private readonly whatsAppNotifications: IncomingNotificationApplicationService
  ) { }

  public async notifyLeadCreated(payload: {
    inquiryId: string;
    folio: string;
    contactPhone: string;
    mainNeed: string | null;
  }): Promise<void> {
    const message = `Nuevo lead ${payload.folio}. Tel: ${payload.contactPhone}. Necesidad: ${payload.mainNeed ?? "pendiente"}.`;
    await this.sendEmail(NotificationEventType.LEAD_CREATED, payload.inquiryId, message);
  }

  public async notifyLeadUpdated(payload: {
    inquiryId: string;
    folio: string;
    summary: string;
  }): Promise<void> {
    const message = `Lead actualizado ${payload.folio}. ${payload.summary}`;
    await this.dispatch(NotificationEventType.LEAD_UPDATED, payload.inquiryId, message);
  }

  public async notifyAppointmentRequested(payload: {
    inquiryId: string;
    folio: string;
    slotText: string;
  }): Promise<void> {
    const message = `Cita solicitada ${payload.folio}: ${payload.slotText}. Enviar link de video llamada.`;
    await this.dispatch(NotificationEventType.APPOINTMENT_REQUESTED, payload.inquiryId, message);
  }

  public async notifyOwnerLeadTemplate(payload: QualifiedLeadFields & { inquiryId: string }): Promise<void> {
    if (!this.whatsAppNotifications.canSend("newProspect")) return;
    try {
      const { inquiryId, ...lead } = payload;
      const { recipients } = await this.whatsAppNotifications.getSettings();
      await Promise.all(recipients.filter(item => item.newProspect).map(async ({ phone }) => {
        try {
          const eventId = await this.notificationRepository.claimQualifiedLeadDelivery(inquiryId, phone, {
            ...lead, to: phone, templateName: Env.metaOwnerLeadTemplateName
          });
          if (!eventId) return;
          await this.whatsAppNotifications.sendQualifiedLead(phone, lead);
          await this.notificationRepository.markSent(eventId);
        } catch (error) {
          logger.error({ inquiryId, errorType: error instanceof Error ? error.name : "Unknown" }, "Qualified lead WhatsApp notification failed");
        }
      }));
    } catch (error) {
      logger.error({ inquiryId: payload.inquiryId, errorType: error instanceof Error ? error.name : "Unknown" }, "Qualified lead WhatsApp notification unavailable");
    }
  }

  private async dispatch(eventType: NotificationEventType, inquiryId: string, text: string): Promise<void> {
    const waEvent = await this.notificationRepository.create({
      inquiryId,
      eventType,
      channel: "WHATSAPP",
      payload: { text }
    });

    try {
      if (Env.adminWhatsAppTo) {
        await this.twilioClient.sendText(Env.adminWhatsAppTo, text);
      }
      await this.notificationRepository.markSent(waEvent.id);
    } catch (error) {
      logger.error({ error }, "Error enviando notificación WhatsApp");
    }

    await this.sendEmail(eventType, inquiryId, text);
  }

  private async sendEmail(eventType: NotificationEventType, inquiryId: string, text: string): Promise<void> {
    const emailEvent = await this.notificationRepository.create({
      inquiryId,
      eventType,
      channel: "EMAIL",
      payload: { text }
    });

    try {
      const sent = await this.emailClient.sendLeadNotification(
        `[Conta Magno] ${eventType}`,
        `<p>${text}</p>`,
        Env.adminEmailTo
      );
      if (sent) {
        await this.notificationRepository.markSent(emailEvent.id);
      }
    } catch (error) {
      logger.error({ error }, "Error enviando notificación email");
    }
  }
}
