import { IIncomingNotificationRepository, IncomingNotificationSettings, NotificationType } from "../../domain/repositories/IIncomingNotificationRepository.js";
import { Env } from "../../infrastructure/config/env.js";
import { MetaWhatsAppClient, MetaWhatsAppTemplateError } from "../../infrastructure/integrations/whatsapp/meta/MetaWhatsAppClient.js";
import { logger } from "../../infrastructure/logging/logger.js";
import { normalizeNotificationPhone } from "../dtos/request/notifications/IncomingNotificationSettingsRequestDTO.js";

export type NotificationTestResult = { recipient: string; accepted: boolean; error?: string };

export type QualifiedLeadFields = {
  folio: string;
  fullName: string;
  phoneE164: string;
  email: string;
  mainNeed: string;
  recommendedPlan: string;
};

type Template = { name: string; languageCode: string };
type ContactActivity = (contactId: string, work: () => Promise<void>) => Promise<void>;

const moderationLabel = (decision?: string) => {
  if (decision === "BLOCKED") return "Bloqueado";
  if (decision === "REVIEW") return "Por revisar";
  return "Prospecto";
};

const sampleLead: QualifiedLeadFields = {
  folio: "CM-PRUEBA",
  fullName: "Contacto de prueba",
  phoneE164: "+525555555555",
  email: "prospecto@example.com",
  mainNeed: "Declaración anual de prueba",
  recommendedPlan: "Asesoría fiscal de prueba"
};

const templates: Record<NotificationType, Template> = {
  firstMessage: { name: Env.metaIncomingMessageTemplateName, languageCode: Env.metaIncomingMessageTemplateLang },
  accountantRequest: { name: Env.metaIncomingMessageTemplateName, languageCode: Env.metaIncomingMessageTemplateLang },
  newProspect: { name: Env.metaOwnerLeadTemplateName, languageCode: Env.metaOwnerLeadTemplateLang }
};

function qualifiedLeadParameters(lead: QualifiedLeadFields): string[] {
  return [lead.folio, lead.fullName, lead.phoneE164, lead.email, lead.mainNeed, lead.recommendedPlan];
}

export class NotificationTestUnavailableError extends Error {}

export class IncomingNotificationApplicationService {
  private dispatching = false;

  constructor(
    private readonly repository: IIncomingNotificationRepository,
    private readonly metaClient: Pick<MetaWhatsAppClient, "sendTemplate">,
    private readonly isMetaConfigured: () => boolean = () => Boolean(Env.metaWhatsAppToken && Env.metaWhatsAppPhoneNumberId),
    private readonly templateFor: (type: NotificationType) => Template = (type) => templates[type]
  ) {}

  public getSettings(): Promise<IncomingNotificationSettings> { return this.repository.getSettings(); }
  public saveSettings(settings: IncomingNotificationSettings): Promise<IncomingNotificationSettings> { return this.repository.saveSettings(settings); }

  public canSend(type: NotificationType): boolean {
    const template = this.templateFor(type);
    return this.isMetaConfigured() && /^[a-z0-9_]{1,512}$/.test(template.name) && /^[a-z]{2,3}(?:_[A-Z]{2})?$/.test(template.languageCode);
  }

  public async dispatchPending(withContactActivity: ContactActivity): Promise<void> {
    if (this.dispatching || !this.canSend("firstMessage")) return;
    this.dispatching = true;
    try {
      const pending = await this.repository.listPending();
      if (!pending.length) return;
      const settings = await this.getSettings();
      const recipients = new Map(settings.recipients.map(item => [item.phone, item]));
      const results = await Promise.allSettled(pending.map(delivery => withContactActivity(delivery.contactId, async () => {
        const kind = delivery.kind;
        if (!this.canSend(kind)) return;
        const decision = await this.repository.getPolicyDecision(delivery.senderWaId);
        if (!await this.repository.claimDelivery(delivery.id)) return;
        if (!recipients.get(delivery.recipient)?.[kind] ||
          (kind === "accountantRequest" && (decision === "BLOCKED" || decision === "REVIEW"))) {
          await this.repository.finishDelivery(delivery.id, { status: "SKIPPED" });
          return;
        }
        let providerMessageId: string;
        try {
          const label = kind === "accountantRequest" ? "Solicitar un contador" : moderationLabel(decision);
          providerMessageId = await this.send(kind, delivery.recipient, this.incomingParameters(label, delivery.senderName, delivery.senderWaId));
        } catch (error) {
          await this.repository.finishDelivery(delivery.id, { status: "FAILED" });
          logger.warn({ deliveryId: delivery.id, errorType: error instanceof Error ? error.name : "Unknown",
            ...(error instanceof MetaWhatsAppTemplateError ? { metaStatus: error.status, metaCode: error.code } : {})
          }, "Incoming WhatsApp notification failed");
          return;
        }
        await this.repository.finishDelivery(delivery.id, { status: "SENT", providerMessageId });
      })));
      for (const [index, result] of results.entries()) {
        if (result.status === "rejected") logger.error({ deliveryId: pending[index].id }, "Could not process incoming WhatsApp notification");
      }
    } finally {
      this.dispatching = false;
    }
  }

  public async sendQualifiedLead(recipient: string, lead: QualifiedLeadFields): Promise<string> {
    return this.send("newProspect", recipient, qualifiedLeadParameters(lead));
  }

  public async testSavedSettings(type: NotificationType): Promise<NotificationTestResult[]> {
    if (!this.canSend(type)) throw new NotificationTestUnavailableError("Revisa las credenciales de Meta y la plantilla de este aviso en el backend");
    const recipients = (await this.getSettings()).recipients.filter(item => item[type]);
    if (!recipients.length) throw new NotificationTestUnavailableError("Guarda al menos un número con este aviso activado antes de enviar la prueba");
    const bodyParameters = type === "newProspect"
      ? qualifiedLeadParameters(sampleLead)
      : this.incomingParameters(type === "accountantRequest" ? "Solicitar un contador" : "Por revisar", sampleLead.fullName, sampleLead.phoneE164);

    return Promise.all(recipients.map(async ({ phone: recipient }) => {
      try {
        await this.send(type, recipient, bodyParameters);
        return { recipient, accepted: true };
      } catch (error) {
        const code = error instanceof MetaWhatsAppTemplateError && error.code ? ` (código ${error.code})` : "";
        return { recipient, accepted: false, error: `Meta no aceptó el envío${code}. Revisa la plantilla aprobada, el idioma y el número destinatario.` };
      }
    }));
  }

  private incomingParameters(label: string, senderName: string, senderWaId: string): string[] {
    const name = senderName.replace(/\s+/g, " ").trim().slice(0, 200) || "Contacto de WhatsApp";
    return [`${label} · ${name}`, `+${normalizeNotificationPhone(senderWaId)}`];
  }

  private async send(type: NotificationType, recipient: string, bodyParameters: string[]): Promise<string> {
    const template = this.templateFor(type);
    const sent = await this.metaClient.sendTemplate({ toWaId: recipient, templateName: template.name,
      languageCode: template.languageCode, bodyParameters });
    if (!sent.id) throw new Error("Meta no devolvió un ID de mensaje");
    return sent.id;
  }
}
