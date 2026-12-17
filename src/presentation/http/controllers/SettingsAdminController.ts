import { Request, Response } from "express";
import { IncomingNotificationSettingsRequestDTO } from "../../../application/dtos/request/notifications/IncomingNotificationSettingsRequestDTO.js";
import { IncomingNotificationApplicationService, NotificationTestUnavailableError } from "../../../application/services/IncomingNotificationApplicationService.js";
import { notificationTypes } from "../../../domain/repositories/IIncomingNotificationRepository.js";

export class SettingsAdminController {
  constructor(private readonly notifications: IncomingNotificationApplicationService) {}

  private availability() {
    return Object.fromEntries(notificationTypes.map(type => [type, this.notifications.canSend(type)]));
  }

  public async get(_req: Request, res: Response): Promise<void> {
    res.json({ data: await this.notifications.getSettings(), templatesAvailable: this.availability() });
  }

  public async update(req: Request, res: Response): Promise<void> {
    const [error, settings] = IncomingNotificationSettingsRequestDTO.validate(req.body);
    if (error || !settings) { res.status(400).json({ message: error }); return; }
    res.json({ data: await this.notifications.saveSettings(settings), templatesAvailable: this.availability() });
  }

  public async test(req: Request, res: Response): Promise<void> {
    const type = notificationTypes.find(candidate => candidate === req.body?.type);
    if (!type) {
      res.status(400).json({ message: "Selecciona el tipo de aviso que quieres probar" });
      return;
    }
    try {
      res.json({ results: await this.notifications.testSavedSettings(type) });
    } catch (error) {
      if (!(error instanceof NotificationTestUnavailableError)) throw error;
      res.status(400).json({ message: error.message });
    }
  }
}
