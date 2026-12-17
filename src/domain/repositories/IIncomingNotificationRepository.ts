export const notificationTypes = ["firstMessage", "newProspect", "accountantRequest"] as const;
export type NotificationType = typeof notificationTypes[number];

export type NotificationRecipient = {
  phone: string;
  firstMessage: boolean;
  newProspect: boolean;
  accountantRequest?: boolean;
};

export type IncomingNotificationSettings = {
  recipients: NotificationRecipient[];
};

export const defaultIncomingNotificationSettings: IncomingNotificationSettings = { recipients: [] };

export type PendingIncomingNotification = {
  id: string;
  kind: Exclude<NotificationType, "newProspect">;
  recipient: string;
  senderName: string;
  senderWaId: string;
  contactId: string;
};

export interface IIncomingNotificationRepository {
  getSettings(): Promise<IncomingNotificationSettings>;
  saveSettings(settings: IncomingNotificationSettings): Promise<IncomingNotificationSettings>;
  listPending(): Promise<PendingIncomingNotification[]>;
  claimDelivery(id: string): Promise<boolean>;
  getPolicyDecision(waId: string): Promise<string | undefined>;
  finishDelivery(id: string, result: { status: "SENT"; providerMessageId: string } | { status: "FAILED" | "SKIPPED" }): Promise<void>;
}
