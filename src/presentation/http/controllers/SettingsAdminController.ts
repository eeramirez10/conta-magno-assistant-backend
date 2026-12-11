import { Request, Response } from "express";
import { IncomingNotificationSettingsRequestDTO } from "../../../application/dtos/request/notifications/IncomingNotificationSettingsRequestDTO.js";
import { IncomingNotificationApplicationService, NotificationTestUnavailableError } from "../../../application/services/IncomingNotificationApplicationService.js";

export class SettingsAdminController {
  constructor(private readonly notifications: IncomingNotificationApplicationService) {}

  private availability() {
    return { firstMessage: this.notifications.canSend("firstMessage"), newProspect: this.notifications.canSend("newProspect") };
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
    const type = req.body?.type;
    if (type !== "firstMessage" && type !== "newProspect") {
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
