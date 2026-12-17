import { IncomingNotificationSettings, NotificationRecipient } from "../../../../domain/repositories/IIncomingNotificationRepository.js";
import { RequestValidator, ValidationTuple } from "../tools/_base.js";

export function normalizeNotificationPhone(value: string): string {
  let digits = value.replace(/\D/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.startsWith("521") && digits.length === 13) digits = `52${digits.slice(3)}`;
  return digits;
}

export function validNotificationPhone(phone: string): boolean {
  return /^[1-9]\d{7,14}$/.test(phone);
}

export class IncomingNotificationSettingsRequestDTO {
  public static validate(payload: unknown): ValidationTuple<IncomingNotificationSettings> {
    if (!RequestValidator.isObject(payload) || !Array.isArray(payload.recipients)) {
      return ["recipients debe ser una lista de destinatarios"];
    }
    if (payload.recipients.length > 10) return ["Puedes configurar hasta 10 números destinatarios"];

    const recipients = new Map<string, NotificationRecipient>();
    for (const value of payload.recipients) {
      if (!RequestValidator.isObject(value) || typeof value.phone !== "string" || !/^\+?[\d\s().-]+$/.test(value.phone.trim())) {
        return ["Cada destinatario debe ser un número de WhatsApp con código de país"];
      }
      const phone = normalizeNotificationPhone(value.phone);
      if (!validNotificationPhone(phone)) return ["Los números deben incluir el código de país y tener entre 8 y 15 dígitos"];
      if (typeof value.firstMessage !== "boolean" || typeof value.newProspect !== "boolean") {
        return ["Configura ambos avisos para cada número destinatario"];
      }
      if (value.accountantRequest !== undefined && typeof value.accountantRequest !== "boolean") {
        return ["La preferencia de solicitar un contador debe estar activa o desactivada"];
      }
      if (recipients.has(phone)) return ["Cada número destinatario debe aparecer una sola vez"];
      const recipient: NotificationRecipient = { phone, firstMessage: value.firstMessage, newProspect: value.newProspect };
      if (typeof value.accountantRequest === "boolean") recipient.accountantRequest = value.accountantRequest;
      recipients.set(phone, recipient);
    }
    return [undefined, { recipients: [...recipients.values()] }];
  }
}
