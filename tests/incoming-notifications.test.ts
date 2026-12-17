import assert from "node:assert/strict";
import test from "node:test";
import express from "express";
import { IncomingNotificationApplicationService } from "../src/application/services/IncomingNotificationApplicationService.js";
import { IncomingNotificationSettingsRequestDTO } from "../src/application/dtos/request/notifications/IncomingNotificationSettingsRequestDTO.js";
import { IIncomingNotificationRepository, IncomingNotificationSettings, PendingIncomingNotification, NotificationType } from "../src/domain/repositories/IIncomingNotificationRepository.js";
import { SettingsAdminController } from "../src/presentation/http/controllers/SettingsAdminController.js";
import { buildAdminRouter } from "../src/presentation/http/routes/admin.routes.js";
import { fixture, deferred } from "./helpers.js";
import { ConversationStage } from "../src/domain/enums/ConversationStage.js";
import { MetaWhatsAppClient, MetaWhatsAppTemplateError } from "../src/infrastructure/integrations/whatsapp/meta/MetaWhatsAppClient.js";

const recipients = [
  { phone: "525511111111", firstMessage: true, newProspect: true },
  { phone: "525522222222", firstMessage: true, newProspect: false },
  { phone: "525533333333", firstMessage: false, newProspect: true },
  { phone: "525544444444", firstMessage: false, newProspect: false }
];
const templateNames = {
  firstMessage: "nombre_aviso_mensaje_recibido",
  accountantRequest: "nombre_aviso_mensaje_recibido",
  newProspect: "aviso_calificacion"
};
const contactActivity = async (_id: string, work: () => Promise<void>) => work();

function notificationsFixture() {
  let settings: IncomingNotificationSettings = { recipients: [] };
  const deliveries = new Map<string, PendingIncomingNotification & { status: string }>();
  const sent: Parameters<MetaWhatsAppClient["sendTemplate"]>[0][] = [];
  let configured = true;
  let decision: string | undefined;
  let send: typeof metaClient.sendTemplate = async () => ({ id: "wamid_test" });
  const repository: IIncomingNotificationRepository = {
    getSettings: async () => settings,
    saveSettings: async (next) => { settings = next; return settings; },
    listPending: async () => [...deliveries.values()].filter(item => item.status === "PENDING"),
    claimDelivery: async (id) => {
      const item = deliveries.get(id);
      if (item?.status !== "PENDING") return false;
      item.status = "SENDING";
      return true;
    },
    getPolicyDecision: async () => decision,
    finishDelivery: async (id, result) => { Object.assign(deliveries.get(id)!, result); }
  };
  const metaClient: Pick<MetaWhatsAppClient, "sendTemplate"> = {
    sendTemplate: async (payload) => { sent.push(payload); return send(payload); }
  };
  const makeService = () => new IncomingNotificationApplicationService(repository, metaClient, () => configured,
    (type) => ({ name: templateNames[type], languageCode: "es_MX" }));
  const service = makeService();
  const record = (status = "PENDING", kind: PendingIncomingNotification["kind"] = "firstMessage") => {
    for (const [i, item] of recipients.entries()) {
      const id = String(i);
      deliveries.set(id, { id, kind, status, recipient: item.phone, senderName: "María Pérez", senderWaId: "5215555555555", contactId: "contact" });
    }
  };
  return { service, makeService, repository, deliveries, sent, record,
    activate: () => service.saveSettings({ recipients }),
    setDecision: (value: string) => { decision = value; },
    setSend: (fn: typeof send) => { send = fn; },
    setConfigured: (value: boolean) => { configured = value; } };
}

test("accountant requests reuse the first-message template with independent recipient settings", async () => {
  const f = notificationsFixture();
  await f.service.saveSettings({ recipients: recipients.map((r, index) => ({ ...r, accountantRequest: index === 2 })) });
  f.record("PENDING", "accountantRequest");
  await Promise.all([f.service.dispatchPending(contactActivity), f.makeService().dispatchPending(contactActivity)]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].toWaId, recipients[2].phone);
  assert.equal(f.sent[0].templateName, templateNames.firstMessage);
  assert.deepEqual(f.sent[0].bodyParameters, ["Solicitar un contador · María Pérez", "+525555555555"]);
  assert.deepEqual((await f.service.testSavedSettings("accountantRequest")).map(item => item.recipient), [recipients[2].phone]);
  assert.deepEqual(f.sent[1].bodyParameters, ["Solicitar un contador · Contacto de prueba", "+525555555555"]);
});

for (const [decision, label] of [["AUTO", "Prospecto"], ["REVIEW", "Por revisar"], ["BLOCKED", "Bloqueado"]]) {
  test(`dispatches a ready ${decision} notice once per eligible recipient, even across workers`, async () => {
    const f = notificationsFixture();
    await f.activate();
    f.setDecision(decision);
    f.record("WAITING");
    await f.service.dispatchPending(contactActivity);
    assert.equal(f.sent.length, 0);
    f.record();
    await Promise.all([f.service.dispatchPending(contactActivity), f.makeService().dispatchPending(contactActivity)]);
    await f.makeService().dispatchPending(contactActivity);
    assert.deepEqual(f.sent.map(item => item.toWaId).sort(), ["525511111111", "525522222222"]);
    for (const item of f.sent) {
      assert.equal(item.templateName, templateNames.firstMessage);
      assert.deepEqual(item.bodyParameters, [`${label} · María Pérez`, "+525555555555"]);
    }
    assert.deepEqual([...f.deliveries.values()].map(item => item.status), ["SENT", "SENT", "SKIPPED", "SKIPPED"]);
  });
}

test("provider rejection and missing IDs are recorded once and a successful claim survives a status-write failure", async () => {
  const f = notificationsFixture();
  await f.activate();
  f.record();
  f.setConfigured(false);
  await f.service.dispatchPending(contactActivity);
  assert.equal(f.sent.length, 0);
  f.setConfigured(true);
  f.setSend(async ({ toWaId }) => {
    if (toWaId === recipients[0].phone) throw new Error("provider unavailable");
    return { id: null };
  });
  await f.service.dispatchPending(contactActivity);
  await f.service.dispatchPending(contactActivity);
  assert.deepEqual([...f.deliveries.values()].map(item => item.status), ["FAILED", "FAILED", "SKIPPED", "SKIPPED"]);
  assert.equal(f.sent.length, 2);

  f.record();
  f.setSend(async () => ({ id: "wamid_success" }));
  f.repository.finishDelivery = async () => { throw new Error("status write failed"); };
  await f.service.dispatchPending(contactActivity);
  await f.service.dispatchPending(contactActivity);
  assert.equal(f.sent.length, 4);
  assert.equal(f.deliveries.get("0")?.status, "SENDING");
});

test("settings tests select saved recipients independently and leave the outbox untouched", async () => {
  const f = notificationsFixture();
  await f.activate();
  f.record("WAITING");
  f.setSend(async ({ toWaId }) => {
    if (toWaId === recipients[1].phone) throw new MetaWhatsAppTemplateError(400, 132001, "simulated");
    return { id: "wamid_success" };
  });
  const first = await f.service.testSavedSettings("firstMessage");
  assert.deepEqual(first.map(item => item.accepted), [true, false]);
  assert.match(first[1].error!, /132001/);
  assert.deepEqual(f.sent[0].bodyParameters, ["Por revisar · Contacto de prueba", "+525555555555"]);
  const prospect = await f.service.testSavedSettings("newProspect");
  assert.deepEqual(prospect.map(item => item.recipient), [recipients[0].phone, recipients[2].phone]);
  assert.equal(f.sent[2].templateName, templateNames.newProspect);
  assert.deepEqual(f.sent[2].bodyParameters, [
    "CM-PRUEBA", "Contacto de prueba", "+525555555555", "prospecto@example.com", "Declaración anual de prueba", "Asesoría fiscal de prueba"
  ]);
  assert.ok([...f.deliveries.values()].every(item => item.status === "WAITING"));
});

test("a slow provider runs inside contact activity so deletion waits for its delivery records", async () => {
  const f = notificationsFixture();
  const contacts = fixture();
  const entered = deferred();
  const release = deferred();
  await f.activate();
  f.record();
  f.setSend(async () => { entered.resolve(); await release.promise; return { id: "accepted" }; });
  for (const item of f.deliveries.values()) item.contactId = contacts.contact.id;
  const sending = f.service.dispatchPending((id, work) => contacts.contactService.withConversationActivity(id, work));
  await entered.promise;
  const deleting = contacts.contactService.deletePermanently(contacts.contact.id);
  assert.equal(contacts.effects.deletedLocally, false);
  release.resolve();
  await sending;
  await deleting;
  assert.equal(contacts.effects.deletedLocally, true);
});

test("Meta requests use positional body parameters and a timeout, and expose rejection codes without a successful send", async () => {
  const originalFetch = globalThis.fetch;
  const bodies: any[] = [];
  globalThis.fetch = async (_url, options) => {
    assert.ok(options?.signal instanceof AbortSignal);
    bodies.push(JSON.parse(options?.body as string));
    if (bodies.length === 1) return new Response(JSON.stringify({ messages: [{ id: "wamid_mock" }] }), { status: 200 });
    return new Response(JSON.stringify({ error: { code: 132001, message: "Template missing" } }), { status: 400 });
  };
  try {
    const client = new MetaWhatsAppClient();
    const payload = { toWaId: "525511111111", templateName: "nombre_aviso_mensaje_recibido", languageCode: "es_MX", bodyParameters: ["María Pérez", "+525533333333"] };
    assert.equal((await client.sendTemplate(payload)).id, "wamid_mock");
    assert.deepEqual(bodies[0].template.components, [{ type: "body", parameters: [{ type: "text", text: "María Pérez" }, { type: "text", text: "+525533333333" }] }]);
    await assert.rejects(client.sendTemplate(payload), (error: unknown) => error instanceof MetaWhatsAppTemplateError && error.code === 132001 && error.status === 400);
  } finally { globalThis.fetch = originalFetch; }
});

test("settings validate both flags, normalize technical phone formats and enforce ten unique recipients", () => {
  const valid = { recipients: [{ ...recipients[0], phone: "+52 (55) 1111-1111" }, ...recipients.slice(1)] };
  assert.deepEqual(IncomingNotificationSettingsRequestDTO.validate(valid)[1], { recipients });
  assert.deepEqual(IncomingNotificationSettingsRequestDTO.validate({ recipients: [] })[1], { recipients: [] });
  for (const invalid of [
    undefined, "525511111111", [{ phone: recipients[0].phone }], [{ ...recipients[0], firstMessage: "true" }],
    [{ ...recipients[0], accountantRequest: "true" }],
    [{ ...recipients[0], phone: "555" }], [{ ...recipients[0], phone: "email@example.com" }],
    [recipients[0], { ...recipients[1], phone: "00525511111111" }],
    Array.from({ length: 11 }, (_, i) => ({ ...recipients[0], phone: String(525511111100 + i) }))
  ]) assert.ok(IncomingNotificationSettingsRequestDTO.validate({ recipients: invalid })[0]);
});

test("authenticated settings save all combinations without sending and validate the test type", async () => {
  const f = notificationsFixture();
  const app = express();
  app.use(express.json());
  app.use(buildAdminRouter({} as any, {} as any, {} as any, {} as any,
    { getAuthenticatedUser: async (token: string) => token === "test_token" ? { id: "admin" } : null } as any,
    new SettingsAdminController(f.service)));
  const server = app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address(); assert.ok(address && typeof address === "object");
  const endpoint = `http://127.0.0.1:${address.port}/api/settings/incoming-notifications`;
  const headers = { Authorization: "Bearer test_token", "Content-Type": "application/json" };
  const postTest = (type?: NotificationType) => fetch(`${endpoint}/test`, { method: "POST", headers, body: JSON.stringify({ type }) });
  try {
    for (const method of ["GET", "PATCH", "POST"]) {
      const response = await fetch(method === "POST" ? `${endpoint}/test` : endpoint, { method });
      assert.equal(response.status, 401);
    }
    assert.deepEqual(await (await fetch(endpoint, { headers })).json(), {
      data: { recipients: [] }, templatesAvailable: { firstMessage: true, newProspect: true, accountantRequest: true }
    });
    assert.equal((await postTest()).status, 400);
    assert.equal((await postTest("firstMessage")).status, 400);
    const saved = await fetch(endpoint, { method: "PATCH", headers, body: JSON.stringify({ recipients }) });
    assert.equal(saved.status, 200);
    assert.deepEqual((await saved.json() as any).data.recipients, recipients);
    assert.equal(f.sent.length, 0);
    for (const type of ["firstMessage", "newProspect"] as const) {
      const tested = await postTest(type);
      assert.equal(tested.status, 200);
      assert.deepEqual((await tested.json() as any).results.map((item: any) => item.recipient), recipients.filter(item => item[type]).map(item => item.phone));
    }
    f.setConfigured(false);
    assert.equal((await postTest("newProspect")).status, 400);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  }
});

test("a duplicate insert race never starts a second assistant turn", async () => {
  const f = fixture(); const add = f.conversationService.addInboundMessage.bind(f.conversationService);
  f.conversationService.addInboundMessage = async (payload) => {
    await add(payload); throw { code: "P2002" };
  };
  const result = await f.orchestrator.processIncoming(f.provider, f.incoming("raced_duplicate"));
  assert.equal(result.folio, "DUPLICATE"); assert.equal(f.sent.length, 0);
});

test("legacy media under AI and human control is stored without invoking the model", async () => {
  const f = fixture(); const audio = { ...f.incoming("audio"), messageType: "audio", text: "" };
  assert.equal((await f.orchestrator.processIncoming(f.provider, audio)).folio, "UNSUPPORTED_MEDIA");
  await f.orchestrator.processIncoming(f.provider, audio);
  f.conversation.stage = ConversationStage.PENDING_HUMAN;
  await f.orchestrator.processIncoming(f.provider, { ...audio, providerMessageId: "audio_human" });
  assert.equal(f.remote.requests.length, 0); assert.equal(f.sent.length, 1);
  assert.ok(f.messages.filter((entry) => entry.direction === "IN").every((entry) => entry.text === "[audio message]"));
});
