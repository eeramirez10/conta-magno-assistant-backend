import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, cp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { PrismaClient } from "@prisma/client";
import { InquiryStatus } from "../src/domain/enums/InquiryStatus.js";

const testUrl = process.env.TEST_DATABASE_URL;
test("additive migrations preserve history and persist notification settings with unique deliveries and cascade cleanup", { skip: !testUrl }, async () => {
  const url = new URL(testUrl!);
  assert.ok(["127.0.0.1", "localhost"].includes(url.hostname) && url.pathname.endsWith("_test"), "Use a disposable local database ending in _test");
  const prisma = new PrismaClient({ datasources: { db: { url: testUrl } } });
  const temp = await mkdtemp(join(tmpdir(), "conta-magno-migration-"));
  const deploy = (schema: string) => execFileSync("pnpm", ["exec", "prisma", "migrate", "deploy", "--schema", schema], {
    cwd: process.cwd(), env: { ...process.env, DATABASE_URL: testUrl }, stdio: "pipe"
  });
  try {
    const tables: any[] = await prisma.$queryRaw`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`;
    assert.equal(tables.length, 0, "Migration test requires an empty database");
    await cp("prisma", temp, { recursive: true });
    await rm(join(temp, "migrations/20261004000000_add_responses_memory"), { recursive: true });
    await rm(join(temp, "migrations/20261004010000_add_incoming_notifications"), { recursive: true });
    await rm(join(temp, "migrations/20261005000000_incoming_notification_cycles"), { recursive: true });
    await rm(join(temp, "migrations/20261210000000_internal_blocking"), { recursive: true });
    await rm(join(temp, "migrations/20261211000000_notification_recipient_preferences"), { recursive: true });
    await rm(join(temp, "migrations/20261216205000_accountant_request_notifications"), { recursive: true });
    const schema = (await readFile(join(temp, "schema.prisma"), "utf8"))
      .replace(/^.*openAiConversationId.*\n/m, "").replace(/^.*openAiSyncedAt.*\n/m, "")
      .replace(/^.*incomingNotifications.*\n/m, "")
      .replace(/^.*incomingNotification(?:Cycle|ClaimedCycle|ResetAt).*\n/gm, "")
      .replace(/^.*automationResumeAfter.*\n/m, "")
      .replace(/\nenum IncomingNotificationTemplateMode \{[^}]*\}/, "")
      .replace(/\nmodel IncomingNotificationSettings \{[^}]*\}/, "")
      .replace(/\nmodel IncomingMessageNotification \{[^}]*\}/, "");
    await writeFile(join(temp, "schema.prisma"), schema);
    deploy(join(temp, "schema.prisma"));
    await prisma.$executeRaw`INSERT INTO "NumberPolicy" ("waId", decision, "remoteStatus", "updatedAt") VALUES ('525555555555', 'BLOCKED', 'FAILED', now())`;
    await prisma.$executeRaw`INSERT INTO "Contact" (id, "waId", "fullName", "phoneE164", "updatedAt") VALUES ('legacy_contact', '525555555555', 'Prueba', '525555555555', now())`;
    await prisma.$executeRaw`INSERT INTO "Conversation" (id, "contactId", provider, "assistantThreadId", "updatedAt") VALUES ('legacy_conversation', 'legacy_contact', 'META', 'thread_preserved', now())`;
    await prisma.$executeRaw`INSERT INTO "Message" (id, "conversationId", direction, text, "rawPayload") VALUES ('legacy_message', 'legacy_conversation', 'IN', 'Historial preservado', '{}')`;
    await cp("prisma/migrations/20261004000000_add_responses_memory", join(temp, "migrations/20261004000000_add_responses_memory"), { recursive: true });
    await cp("prisma/migrations/20261004010000_add_incoming_notifications", join(temp, "migrations/20261004010000_add_incoming_notifications"), { recursive: true });
    deploy(join(temp, "schema.prisma"));
    await prisma.$executeRaw`INSERT INTO "IncomingMessageNotification" (id, "messageId", recipient, status) VALUES ('legacy_alert', 'legacy_message', '525544444444', 'SENT')`;
    await prisma.$executeRaw`INSERT INTO "Inquiry" (id, folio, "contactId", "conversationId", status, "updatedAt") VALUES ('legacy_inquiry', 'CM-LEGACY', 'legacy_contact', 'legacy_conversation', 'QUALIFIED', now())`;
    await prisma.$executeRaw`INSERT INTO "IncomingNotificationSettings" (id, enabled, recipients, "updatedAt")
      VALUES ('incoming-whatsapp', true, ARRAY['+525511111111', '5215522222222', '00525511111111'], now())`;
    await prisma.$executeRaw`INSERT INTO "IncomingMessageNotification" (id, "messageId", recipient)
      VALUES ('legacy_in_flight', 'legacy_message', '525511111111')`;
    await prisma.$executeRaw`INSERT INTO "NotificationEvent" (id, "inquiryId", "eventType", channel, payload) VALUES
      ('legacy_owner', 'legacy_inquiry', 'OWNER_LEAD_TEMPLATE_SENT', 'WHATSAPP', '{"to":"whatsapp:+525522222222"}'),
      ('legacy_owner_duplicate', 'legacy_inquiry', 'OWNER_LEAD_TEMPLATE_SENT', 'WHATSAPP', '{"to":"5215522222222"}')`;
    deploy(resolve("prisma/schema.prisma"));
    const blockedPolicy = await prisma.numberPolicy.findUniqueOrThrow({ where: { waId: '525555555555' } });
    assert.equal(blockedPolicy.decision, 'BLOCKED');
    assert.equal(blockedPolicy.remoteStatus, null);
    assert.equal(blockedPolicy.automationResumeAfter, null);
    const conversation = await prisma.conversation.findUniqueOrThrow({ where: { id: "legacy_conversation" } });
    assert.equal(conversation.assistantThreadId, "thread_preserved");
    assert.equal(conversation.openAiConversationId, null);
    const message = await prisma.message.findUniqueOrThrow({ where: { id: "legacy_message" } });
    assert.equal(message.text, "Historial preservado"); assert.equal(message.openAiSyncedAt, null);
    await prisma.conversation.update({ where: { id: conversation.id }, data: { openAiConversationId: "conv_unique" } });
    await assert.rejects(prisma.conversation.create({ data: { contactId: "legacy_contact", provider: "META", openAiConversationId: "conv_unique" } }), (error: any) => error.code === "P2002");
    const at = new Date();
    await prisma.message.updateMany({ where: { id: message.id }, data: { openAiSyncedAt: at } });
    assert.equal((await prisma.message.findUniqueOrThrow({ where: { id: message.id } })).openAiSyncedAt?.getTime(), at.getTime());
    process.env.DATABASE_URL = testUrl!;
    const { PrismaConversationRepository } = await import("../src/infrastructure/repositories/PrismaConversationRepository.js");
    const { PrismaMessageRepository } = await import("../src/infrastructure/repositories/PrismaMessageRepository.js");
    const { prisma: repositoryClient } = await import("../src/infrastructure/database/prisma.js");
    try {
      const conversationRepo = new PrismaConversationRepository();
      const messageRepo = new PrismaMessageRepository();
      await conversationRepo.setOpenAiConversationId(conversation.id, "conv_rebuilt");
      const rebuilt = await conversationRepo.findById(conversation.id);
      assert.equal(rebuilt?.openAiConversationId, "conv_rebuilt");
      assert.equal(rebuilt?.assistantThreadId, "thread_preserved");
      assert.equal((await messageRepo.listByConversationId(conversation.id))[0].openAiSyncedAt, null);
      await messageRepo.markOpenAiSynced([message.id], at);
      assert.equal((await messageRepo.listByConversationId(conversation.id))[0].openAiSyncedAt?.getTime(), at.getTime());
      await conversationRepo.updateStage(conversation.id, "PENDING_HUMAN" as any);
      assert.equal((await conversationRepo.updateStageUnlessHumanControls(conversation.id, "COMPLETED" as any)).stage, "PENDING_HUMAN");
      const { PrismaIncomingNotificationRepository, requestAccountant } = await import("../src/infrastructure/repositories/PrismaIncomingNotificationRepository.js");
      const notificationRepo = new PrismaIncomingNotificationRepository("whatsapp:+525522222222");
      const migrated = { recipients: [
        { phone: "525511111111", firstMessage: true, newProspect: false, accountantRequest: true },
        { phone: "525522222222", firstMessage: true, newProspect: true, accountantRequest: true }
      ] };
      assert.deepEqual(await Promise.all([notificationRepo.getSettings(), notificationRepo.getSettings()]), [migrated, migrated]);
      assert.deepEqual(await new PrismaIncomingNotificationRepository("whatsapp:+525599999999").getSettings(), migrated);
      assert.deepEqual(await notificationRepo.listPending(), []);
      assert.equal((await prisma.incomingMessageNotification.findUniqueOrThrow({ where: { id: "legacy_in_flight" } })).status, "SENDING");
      const settings = { recipients: [
        ...migrated.recipients,
        { phone: "525533333333", firstMessage: false, newProspect: true, accountantRequest: true },
        { phone: "525544444444", firstMessage: false, newProspect: false, accountantRequest: true }
      ] };
      await notificationRepo.saveSettings(settings);
      await prisma.incomingNotificationSettings.update({ where: { id: "incoming-whatsapp" }, data: {
        enabled: false, templateMode: "OWNER_LEAD", templateName: "legacy_template", languageCode: "en"
      } });
      assert.deepEqual(await notificationRepo.getSettings(), settings);
      assert.equal(await prisma.notificationEvent.count({ where: { inquiryId: "legacy_inquiry" } }), 2);
      const { PrismaNotificationRepository } = await import("../src/infrastructure/repositories/PrismaNotificationRepository.js");
      const eventRepo = new PrismaNotificationRepository();
      assert.equal(await eventRepo.claimQualifiedLeadDelivery("legacy_inquiry", "525522222222", {}), null);
      const otherClaims = await Promise.all([
        eventRepo.claimQualifiedLeadDelivery("legacy_inquiry", "525533333333", {}),
        eventRepo.claimQualifiedLeadDelivery("legacy_inquiry", "525533333333", {})
      ]);
      assert.equal(otherClaims.filter(Boolean).length, 1);
      assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: "legacy_contact" } })).incomingNotificationClaimedCycle, 0);
      assert.ok((await prisma.inquiry.findUniqueOrThrow({ where: { id: "legacy_inquiry" } })).incomingNotificationResetAt);
      const { PrismaInquiryRepository } = await import("../src/infrastructure/repositories/PrismaInquiryRepository.js");
      const inquiryRepo = new PrismaInquiryRepository();
      await inquiryRepo.updateStatus("legacy_inquiry", InquiryStatus.CLOSED);
      assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: "legacy_contact" } })).incomingNotificationCycle, 0);
      const next = await inquiryRepo.createOpen({ contactId: "legacy_contact", conversationId: conversation.id, folio: "CM-NEXT" });
      const before = await messageRepo.create({ conversationId: conversation.id, direction: "IN", providerMessageId: "before_qualification", text: "Before qualification", rawPayload: {} });
      await inquiryRepo.updateStatus(next.id, InquiryStatus.QUALIFIED);
      assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: "legacy_contact" } })).incomingNotificationCycle, 1);
      const deliveriesFor = (messageId: string) => prisma.incomingMessageNotification.findMany({ where: { messageId }, orderBy: { recipient: "asc" } });
      assert.deepEqual(await deliveriesFor(before.id), []);
      const followups = await Promise.all(["first_followup", "second_followup"].map(providerMessageId =>
        messageRepo.create({ conversationId: conversation.id, direction: "IN", providerMessageId, text: "Followup", rawPayload: {} })
      ));
      const batches = await Promise.all(followups.map(item => deliveriesFor(item.id)));
      assert.deepEqual(batches.map(items => items.length).sort(), [0, 2]);
      const [delivery] = batches.find(items => items.length)!;
      const claims = await Promise.all([notificationRepo.claimDelivery(delivery.id), notificationRepo.claimDelivery(delivery.id)]);
      assert.equal(claims.filter(Boolean).length, 1);
      await notificationRepo.finishDelivery(delivery.id, { status: "SENT", providerMessageId: "wamid_accepted" });
      assert.equal((await prisma.incomingMessageNotification.findUniqueOrThrow({ where: { id: delivery.id } })).status, "SENT");
      await inquiryRepo.updateStatus(next.id, InquiryStatus.QUALIFIED);
      await inquiryRepo.updateStatus(next.id, InquiryStatus.CLOSED);
      assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: "legacy_contact" } })).incomingNotificationCycle, 1);
      const automatic = await inquiryRepo.createOpen({ contactId: "legacy_contact", conversationId: conversation.id, folio: "CM-AUTO" });
      await Promise.all([inquiryRepo.updateStatus(automatic.id, InquiryStatus.CLOSED), inquiryRepo.updateStatus(automatic.id, InquiryStatus.CLOSED)]);
      assert.equal((await prisma.contact.findUniqueOrThrow({ where: { id: "legacy_contact" } })).incomingNotificationCycle, 2);
      const afterAutomatic = await messageRepo.create({ conversationId: conversation.id, direction: "IN", text: "After automatic completion", rawPayload: {} });
      assert.equal((await deliveriesFor(afterAutomatic.id)).length, 2);
      await prisma.contact.create({ data: { id: "independent_contact", waId: "525566666666", fullName: "Otro contacto", phoneE164: "+525566666666" } });
      const independent = await prisma.conversation.create({ data: { contactId: "independent_contact", provider: "META" } });
      const independentMessage = await messageRepo.create({ conversationId: independent.id, direction: "IN", text: "Independent contact", rawPayload: {} });
      assert.equal((await deliveriesFor(independentMessage.id)).length, 2);
      const { PrismaContactRepository } = await import("../src/infrastructure/repositories/PrismaContactRepository.js");
      await new PrismaContactRepository().deleteWithRelations("legacy_contact");
      assert.equal(await prisma.incomingMessageNotification.count(), 2);
      assert.equal(await prisma.notificationEvent.count(), 0);
      assert.deepEqual(await notificationRepo.getSettings(), settings);
      await prisma.incomingNotificationSettings.delete({ where: { id: "incoming-whatsapp" } });
      const distinctOwner = new PrismaIncomingNotificationRepository("whatsapp:+525599999999");
      const ownerOnly = { recipients: [{ phone: "525599999999", firstMessage: false, newProspect: true, accountantRequest: true }] };
      assert.deepEqual(await Promise.all([distinctOwner.getSettings(), distinctOwner.getSettings()]), [ownerOnly, ownerOnly]);
      await distinctOwner.saveSettings({ recipients: [] });
      assert.deepEqual(await distinctOwner.getSettings(), { recipients: [] });

      const tenExisting = Array.from({ length: 10 }, (_, index) => ({
        phone: String(525511111100 + index), firstMessage: true, newProspect: false, accountantRequest: true
      }));
      await prisma.incomingNotificationSettings.update({
        where: { id: "incoming-whatsapp" },
        data: { recipientPreferences: tenExisting, ownerRecipientImported: false }
      });
      assert.deepEqual(await distinctOwner.getSettings(), { recipients: [...tenExisting, ...ownerOnly.recipients] });

      const recipients = [
        migrated.recipients[0],
        { ...migrated.recipients[1], accountantRequest: false },
        { phone: "525566666666", firstMessage: false, newProspect: false, accountantRequest: true }
      ];
      await notificationRepo.saveSettings({ recipients });
      const legacyPayload = recipients.map(({ phone, firstMessage, newProspect }) => ({ phone, firstMessage, newProspect }));
      assert.deepEqual(await notificationRepo.saveSettings({ recipients: legacyPayload }), { recipients });
      await conversationRepo.updateStage(independent.id, "COMPLETED" as any);
      const requests = await Promise.all([
        requestAccountant(independent.id, independentMessage.id),
        requestAccountant(independent.id, independentMessage.id)
      ]);
      assert.equal(requests.filter(Boolean).length, 1);
      assert.equal((await conversationRepo.findById(independent.id))?.stage, "PENDING_HUMAN");
      const deliveries = await deliveriesFor(independentMessage.id);
      assert.equal(deliveries.filter(item => item.kind === "firstMessage").length, 2);
      assert.deepEqual(deliveries.filter(item => item.kind === "accountantRequest").map(item => item.recipient), [recipients[0].phone]);
      await conversationRepo.updateStage(independent.id, "QUALIFYING" as any);
      assert.equal(await requestAccountant(independent.id, independentMessage.id), false);
      assert.equal((await conversationRepo.findById(independent.id))?.stage, "QUALIFYING");
    } finally { await repositoryClient.$disconnect(); }

  } finally {
    await prisma.$disconnect();
    await rm(temp, { recursive: true, force: true });
  }
});
