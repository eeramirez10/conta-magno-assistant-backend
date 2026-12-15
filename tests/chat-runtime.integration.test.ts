import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, rm, readFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const url=process.env.CHAT_TEST_DATABASE_URL;
test('chat runtime persists moderation, attachments, single-use links and control across instances', {skip:!url}, async()=>{
 const parsed=new URL(url!);assert.equal(parsed.hostname,'127.0.0.1');assert.ok(parsed.pathname.endsWith('_test'));
 process.env.DATABASE_URL=url!;
 const {prisma}=await import('../src/infrastructure/database/prisma.js');
 const {ChatRuntime}=await import('../src/infrastructure/chat/ChatRuntime.js');
 const directory=await mkdtemp(join(tmpdir(),'conta-chat-'));process.env.MEDIA_STORAGE_DIR=directory;
 let disposition='RELEVANT';let replies=0;let blockFails=false;
 const contacts:any={isDeleting:()=>false,withConversationActivity:async(_id:string,work:()=>Promise<any>)=>work(),upsert:async(d:any)=>prisma.contact.upsert({where:{waId:d.waId},update:{},create:{waId:d.waId,fullName:d.fullName,phoneE164:d.phoneE164}})};
 const conversations:any={createOrGetActive:async(contactId:string)=>await prisma.conversation.findFirst({where:{contactId}})??prisma.conversation.create({data:{contactId,provider:'META'}}),takeHumanControl:async(id:string)=>prisma.conversation.update({where:{id},data:{stage:'PENDING_HUMAN'}})};
 const runtime=new ChatRuntime(conversations,contacts,{processSavedIncoming:async()=>{replies++}} as any,{sendTextMessage:async()=>({providerMessageId:'out-test'})} as any,{conversationUpdated:()=>{}} as any,{} as any);
 const internal=runtime as any;
 internal.ai={responses:{create:async(p:any)=>({status:'completed',output_text:JSON.stringify(p.instructions.startsWith('Clasifica')?{decision:disposition,reason:'synthetic'}:{shouldReply:false,messageId:null})})},files:{create:async()=>({id:'file-test'}),delete:async()=>{}}};
 internal.meta=async()=>{if(blockFails)throw new Error('Meta rejected');return {success:true}};
 const incoming=(id:string,text='Necesito contabilidad')=>({entry:[{changes:[{value:{messages:[{id,from:'525511111111',type:'text',text:{body:text}}]}}]}]});
 try{
  await mkdir(directory,{recursive:true});
  await runtime.ingest(incoming('first'));await runtime.ingest(incoming('first'));
  assert.equal(await prisma.message.count(),1);
  await internal.tick();assert.equal(replies,1);
  const c=await prisma.conversation.findFirstOrThrow();
  disposition='PROMOTION';await runtime.ingest(incoming('ad','Publicidad de prueba'));await internal.tick();
  assert.equal((await runtime.state(c.id)).policy.decision,'REVIEW');assert.equal(replies,1);
  await runtime.setPolicy('525511111111','APPROVED');await internal.tick();
  const taken=await runtime.take(c.id);assert.ok(taken.control);
  await assert.rejects(runtime.activity(c.id,'stale-session'));
  await runtime.activity(c.id,taken.control!.sessionId);
  await prisma.chatControl.update({where:{conversationId:c.id},data:{expiresAt:new Date(0)}});
  await internal.finishLease(c.id,taken.control!.sessionId,true);
  assert.equal((await prisma.conversation.findUniqueOrThrow({where:{id:c.id}})).stage,'QUALIFYING');
  assert.equal((await runtime.state(c.id)).control,null);
  const upload=await runtime.createLink(c.id);const token=upload.split('/').at(-1)!;
  await runtime.receiveUpload(token,{buffer:Buffer.from('<invoice total="1"/>'),originalname:'invoice.xml'} as any);
  await assert.rejects(runtime.receiveUpload(token,{buffer:Buffer.from('x'),originalname:'x.csv'} as any));
  const a=await prisma.chatAttachment.findFirstOrThrow();
  assert.equal((await runtime.readAttachment(a.id,c.id))[1].type,'input_file');
  assert.equal((await runtime.readAttachment(a.id,'another'))[0].type,'input_text');
  const link=await runtime.createLink(c.id,a.id);assert.equal((await runtime.resolveLink(link.split('/').at(-1)!)).mode,'DOWNLOAD');
  // Reproduce a received PDF: metadata -> bounded CDN redirect -> bytes -> native file input.
  const originalFetch=globalThis.fetch;const originalMeta=internal.meta;
  const pdf=Buffer.from('%PDF-1.4\n1 0 obj<</Type/Catalog>>endobj\n%%EOF');
  internal.meta=async()=>({url:'https://lookaside.fbsbx.com/test.pdf',file_size:pdf.length});
  let downloads=0;
  globalThis.fetch=async()=>++downloads===1?new Response(null,{status:302,headers:{location:'https://cdn.fbsbx.com/test.pdf'}}):new Response(pdf,{headers:{'content-type':'application/pdf'}});
  try{
   await runtime.ingest({entry:[{changes:[{value:{messages:[{id:'pdf-test',from:'525511111111',type:'document',document:{id:'media-test',filename:'balance.2026',mime_type:'application/pdf'}}]}}]}]});
   const received=await prisma.chatAttachment.findFirstOrThrow({where:{providerMediaId:'media-test'}});
   const prepared=await runtime.retryAttachment(received.id);assert.equal(prepared.ok,true);
   let uploadedName='';internal.ai.files.create=async(p:any)=>{uploadedName=p.file.name;return{id:'file-pdf'}};
   const parts=await runtime.readAttachment(received.id,c.id);assert.equal(parts[1].type,'input_file');assert.equal(uploadedName,'balance.2026.pdf');
   assert.equal(downloads,2);assert.equal((await prisma.chatAttachment.findUniqueOrThrow({where:{id:received.id}})).status,'READY');
  }finally{globalThis.fetch=originalFetch;internal.meta=originalMeta}
  const {default:express}=await import('express');
  const {chatCapabilitiesRouter}=await import('../src/presentation/http/routes/chatCapabilities.routes.js');
  const app=express();app.use(express.json());app.use(chatCapabilitiesRouter(runtime,{getAuthenticatedUser:async(token:string)=>token==='test'?{id:'test',username:'test'}:null} as any));
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  const address=server.address() as {port:number};const base=`http://127.0.0.1:${address.port}`;
  try{
   const received=await prisma.chatAttachment.findFirstOrThrow({where:{providerMediaId:'media-test'}});
   const denied=await fetch(`${base}/api/attachments/${received.id}/content`);assert.equal(denied.status,401);
   const response=await fetch(`${base}/api/attachments/${received.id}/content`,{headers:{Authorization:'Bearer test'}});assert.equal(response.status,200);assert.ok(response.headers.get('content-type')?.includes('application/pdf'));assert.ok((await response.text()).startsWith('%PDF-'));
   // Persisted development paths must resolve against this server's volume.
   const source=join(directory,'voice.ogg');
   execFileSync('ffmpeg',['-loglevel','error','-f','lavfi','-i','anullsrc=channel_layout=mono:sample_rate=16000','-t','0.2','-y',source]);
   const voiceBytes=await readFile(source);
   const voice=await prisma.chatAttachment.create({data:{messageId:received.messageId,name:'voice.ogg',mime:'audio/ogg',status:'READY',path:'/Users/other/storage/voice.ogg',playbackPath:'/Users/other/storage/voice.ogg.mp3',transcript:'Transcripción conservada',providerMediaId:'voice-media'}});
   const voiceUrl=`${base}/api/attachments/${voice.id}/content?playback=1`;
   const audio=await fetch(voiceUrl,{headers:{Authorization:'Bearer test'}});
   assert.equal(audio.status,200);assert.ok(audio.headers.get('content-type')?.includes('audio/mpeg'));assert.ok((await audio.arrayBuffer()).byteLength>0);
   await rm(source);await rm(`${source}.mp3`);
   const metaBefore=internal.meta;const fetchBefore=globalThis.fetch;
   internal.meta=async()=>({url:'https://cdn.fbsbx.com/voice.ogg',file_size:voiceBytes.length});
   globalThis.fetch=async(input:any,init:any)=>String(input)==='https://cdn.fbsbx.com/voice.ogg'?new Response(voiceBytes):fetchBefore(input,init);
   try{
    const recovered=await fetch(voiceUrl,{headers:{Authorization:'Bearer test'}});
    assert.equal(recovered.status,200);assert.ok((await recovered.arrayBuffer()).byteLength>0);
    assert.equal((await prisma.chatAttachment.findUniqueOrThrow({where:{id:voice.id}})).transcript,'Transcripción conservada');
   }finally{internal.meta=metaBefore;globalThis.fetch=fetchBefore}
   const missing=await prisma.chatAttachment.create({data:{messageId:received.messageId,name:'missing.ogg',mime:'audio/ogg',status:'READY',path:'/foreign/missing',transcript:'Conservada'}});
   assert.equal((await fetch(`${base}/api/attachments/${missing.id}/content?playback=1`,{headers:{Authorization:'Bearer test'}})).status,404);
   blockFails=true;
   const result=await fetch(`${base}/api/conversations/${c.id}/policy`,{method:'POST',headers:{Authorization:'Bearer test','Content-Type':'application/json'},body:JSON.stringify({decision:'BLOCKED'})});assert.equal(result.status,200);assert.equal((await result.json() as any).data.remoteStatus,null);
  }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
  blockFails=true;const blocked=await runtime.setPolicy('525511111111','BLOCKED');assert.equal(blocked.remoteStatus,null);assert.equal(blocked.warning,null);
  assert.equal(await runtime.allowed('525511111111'),false);
  assert.equal((await runtime.state(c.id)).policy.remoteStatus,null);
  const before=await prisma.chatJob.count();await runtime.ingest(incoming('blocked'));assert.equal(await prisma.chatJob.count(),before);
  assert.equal((await runtime.resolveLink(link.split('/').at(-1)!)).mode,'DOWNLOAD');
  blockFails=false;await runtime.setPolicy('525511111111','BLOCKED');await runtime.setPolicy('525511111111','APPROVED');
  const fresh=await runtime.take(c.id);await assert.rejects(runtime.sendFiles(c.id,taken.control!.sessionId,[],'stale'));
  assert.notEqual(fresh.control!.sessionId,taken.control!.sessionId);
  // Read-only AI decisions persist across runtime instances, including approved numbers.
  const aiCreate=internal.ai.responses.create;
  let scopeDecision='OUT_OF_SCOPE';
  let scopeReply: string | null = 'Aviso del modelo';
  internal.ai.responses.create=async()=>({status:'completed',output_text:JSON.stringify({assessment:{decision:scopeDecision,replyText:scopeReply}})});
  const scopeMessage=async(text:string)=>prisma.message.create({data:{conversationId:c.id,direction:'IN',text,rawPayload:{}}});
  const firstScope=await scopeMessage('Tema personal');
  assert.equal((await runtime.scopeGate(c.id,firstScope.id,async()=>true)).replyText,'Aviso del modelo');
  assert.equal((await runtime.scopeGate(c.id,firstScope.id,async()=>true)).replyText,null);
  const restarted=new ChatRuntime(conversations,contacts,{} as any,{} as any,{conversationUpdated:()=>{}} as any,{} as any);
  (restarted as any).ai=internal.ai;
  scopeReply=null;
  const secondScope=await scopeMessage('Insistencia personal');
  assert.equal((await restarted.scopeGate(c.id,secondScope.id,async()=>true)).replyText,null);
  assert.equal((await runtime.state(c.id)).scopeControl.state,'PAUSED');
  scopeDecision='IN_SCOPE';
  const relevant=await scopeMessage('Necesito una declaración anual');
  assert.equal((await restarted.scopeGate(c.id,relevant.id,async()=>true)).proceed,true);
  assert.equal((await runtime.state(c.id)).scopeControl.state,'ACTIVE');
  const interrupted=await scopeMessage('Nuevo mensaje');
  assert.equal((await runtime.scopeGate(c.id,interrupted.id,async()=>false)).proceed,false);
  assert.equal((await prisma.message.findUniqueOrThrow({where:{id:interrupted.id}})).rawPayload.scopeAssessment,undefined);
  internal.ai.responses.create=aiCreate;
  await runtime.cleanup([c.id]);
 }finally{await prisma.$disconnect();await rm(directory,{recursive:true,force:true})}
});

test('internal blocks preserve manual access, cancel automation and wait for fresh messages across restarts', {skip:!url}, async()=>{
 const parsed=new URL(url!);assert.equal(parsed.hostname,'127.0.0.1');assert.ok(parsed.pathname.endsWith('_test'));
 process.env.DATABASE_URL=url!;
 const {prisma}=await import('../src/infrastructure/database/prisma.js');
 const {ChatRuntime}=await import('../src/infrastructure/chat/ChatRuntime.js');
 const directory=await mkdtemp(join(tmpdir(),'conta-block-'));process.env.MEDIA_STORAGE_DIR=directory;
 const waId='525522222222';let replies=0;let assessments=0;let manualSends=0;
 const contacts:any={isDeleting:()=>false,withConversationActivity:async(_id:string,work:()=>Promise<any>)=>work(),upsert:async(d:any)=>prisma.contact.upsert({where:{waId:d.waId},update:{},create:{waId:d.waId,fullName:d.fullName,phoneE164:d.phoneE164}})};
 const conversations:any={createOrGetActive:async(contactId:string)=>await prisma.conversation.findFirst({where:{contactId}})??prisma.conversation.create({data:{contactId,provider:'META'}}),takeHumanControl:async(id:string)=>prisma.conversation.update({where:{id},data:{stage:'PENDING_HUMAN'}})};
 const makeRuntime=()=>{
  const runtime=new ChatRuntime(conversations,contacts,{processSavedIncoming:async()=>{replies++}} as any,{sendTextMessage:async()=>{manualSends++;return{providerMessageId:`manual-${manualSends}`}}} as any,{conversationUpdated:()=>{}} as any,{} as any);
  (runtime as any).meta=async()=>{throw new Error('Unexpected Meta call')};
  (runtime as any).assess=async()=>{assessments++;return{decision:'RELEVANT',reason:'synthetic',shouldReply:false,messageId:null}};
  return runtime;
 };
 const runtime=makeRuntime();const internal=runtime as any;
 const ingest=(id:string)=>runtime.ingest({entry:[{changes:[{value:{messages:[{id,from:waId,type:'text',text:{body:id}}]}}]}]});
 try{
  await ingest('queued-before-block');
  const contact=await prisma.contact.findUniqueOrThrow({where:{waId}});
  const c=await prisma.conversation.findFirstOrThrow({where:{contactId:contact.id}});
  const oldMessage=await prisma.message.findUniqueOrThrow({where:{providerMessageId:'queued-before-block'}});
  const taken=await runtime.take(c.id);
  const result=await runtime.setPolicy(waId,'BLOCKED');assert.deepEqual(result,{decision:'BLOCKED',remoteStatus:null,warning:null});
  assert.equal((await prisma.chatJob.findUniqueOrThrow({where:{id:'in:queued-before-block'}})).status,'CANCELLED');
  await runtime.assertControl(c.id,taken.control!.sessionId);
  await runtime.sendFiles(c.id,taken.control!.sessionId,[{buffer:Buffer.from('<invoice/>'),originalname:'manual.xml'}] as any,'Respuesta manual');
  assert.equal(manualSends,1);
  // Exercise the same authenticated HTTP guard and text service used by the inbox.
  const {default:express}=await import('express');
  const {chatCapabilitiesRouter}=await import('../src/presentation/http/routes/chatCapabilities.routes.js');
  const {ConversationAdminController}=await import('../src/presentation/http/controllers/ConversationAdminController.js');
  const {ConversationApplicationService}=await import('../src/application/services/ConversationApplicationService.js');
  const {PrismaConversationRepository}=await import('../src/infrastructure/repositories/PrismaConversationRepository.js');
  const {PrismaMessageRepository}=await import('../src/infrastructure/repositories/PrismaMessageRepository.js');
  const {PrismaContactRepository}=await import('../src/infrastructure/repositories/PrismaContactRepository.js');
  const {ConversationDomainService}=await import('../src/domain/services/ConversationDomainService.js');
  const service=new ConversationApplicationService(new PrismaConversationRepository(),new PrismaMessageRepository(),new PrismaContactRepository(),{sendText:async()=>{manualSends++;return{id:'manual-text-test'}}} as any,new ConversationDomainService(),{conversationUpdated:()=>{},messageCreated:()=>{}} as any,{} as any);
  const controller=new ConversationAdminController(service,{} as any);
  const app=express();app.use(express.json());app.use(chatCapabilitiesRouter(runtime,{getAuthenticatedUser:async()=>({id:'test',username:'test'})} as any));
  app.post('/api/conversations/:id/messages',(req,res,next)=>{void controller.sendMessage(req,res).catch(next)});
  const server=app.listen(0,'127.0.0.1');await new Promise<void>(resolve=>server.once('listening',resolve));
  try{
   const port=(server.address() as {port:number}).port;
   const response=await fetch(`http://127.0.0.1:${port}/api/conversations/${c.id}/messages`,{method:'POST',headers:{Authorization:'Bearer test','Content-Type':'application/json'},body:JSON.stringify({controlSessionId:taken.control!.sessionId,text:'Atención humana mientras la IA está bloqueada'})});
   assert.equal(response.status,201);assert.equal((await response.json() as any).data.text,'Atención humana mientras la IA está bloqueada');
   assert.equal(await runtime.allowed(waId),false);assert.equal(manualSends,2);
  }finally{await new Promise<void>((resolve,reject)=>server.close(error=>error?reject(error):resolve()))}
  const before=await prisma.chatJob.count({where:{conversationId:c.id}});
  await ingest('received-while-blocked');
  await runtime.ingest({entry:[{changes:[{value:{messages:[{id:'blocked-document',from:waId,type:'document',document:{id:'blocked-media',filename:'blocked.pdf',mime_type:'application/pdf'}}]}}]}]});
  assert.equal(await prisma.chatJob.count({where:{conversationId:c.id}}),before);
  assert.equal((await runtime.state(c.id)).attachments.some(a=>a.name==='blocked.pdf'),true);
  assert.equal(await runtime.allowed(waId),false);
  assert.deepEqual(await runtime.readAttachment((await prisma.chatAttachment.findFirstOrThrow({where:{providerMediaId:'blocked-media'}})).id,c.id),[]);
  await runtime.release(c.id,taken.control!.sessionId);
  const jobs=await prisma.chatJob.count({where:{conversationId:c.id}});
  // Historic failed synchronization does not prevent local unblock.
  await prisma.numberPolicy.update({where:{waId},data:{remoteStatus:'FAILED',reason:'Old Meta error'}});
  await runtime.setPolicy(waId,'APPROVED');
  assert.equal(await prisma.chatJob.count({where:{conversationId:c.id}}),jobs);
  assert.equal((await runtime.state(c.id)).policy.remoteStatus,null);
  assert.equal(await runtime.allowed(waId,oldMessage.id),false);
  const restarted=makeRuntime();
  await (restarted as any).runJob({id:'old-inbound',conversationId:c.id,messageId:oldMessage.id,kind:'INBOUND'});
  await (restarted as any).runJob({id:'resume-after-unblock',conversationId:c.id,messageId:null,kind:'RESUME',createdAt:new Date()});
  assert.equal(assessments,0);assert.equal(replies,0);
  await new Promise(resolve=>setTimeout(resolve,5));
  await ingest('new-after-unblock');
  const fresh=await prisma.chatJob.findUniqueOrThrow({where:{id:'in:new-after-unblock'}});
  // A stale resume must not answer the new message in addition to its own job.
  await (restarted as any).runJob({id:'old-resume',conversationId:c.id,messageId:null,kind:'RESUME',createdAt:oldMessage.createdAt});
  assert.equal(replies,0);
  await (restarted as any).runJob(fresh);assert.equal(replies,1);
  // An old classification cannot turn an operator's block into REVIEW.
  await runtime.setPolicy(waId,'AUTO');
  await ingest('classification-race');
  internal.assess=async()=>{assessments++;await runtime.setPolicy(waId,'BLOCKED');return{decision:'PROMOTION',reason:'late classification'}};
  await internal.runJob(await prisma.chatJob.findUniqueOrThrow({where:{id:'in:classification-race'}}));
  assert.equal((await runtime.state(c.id)).policy.decision,'BLOCKED');assert.equal(replies,1);
  // A quick unblock also invalidates the in-flight classification result.
  await runtime.setPolicy(waId,'AUTO');await new Promise(resolve=>setTimeout(resolve,5));await ingest('classification-unblock-race');
  internal.assess=async()=>{assessments++;await runtime.setPolicy(waId,'BLOCKED');await runtime.setPolicy(waId,'APPROVED');return{decision:'PROMOTION',reason:'stale'}};
  await internal.runJob(await prisma.chatJob.findUniqueOrThrow({where:{id:'in:classification-unblock-race'}}));
  assert.equal((await runtime.state(c.id)).policy.decision,'APPROVED');assert.equal(replies,1);
  await new Promise(resolve=>setTimeout(resolve,5));await ingest('needs-approval');
  await prisma.numberPolicy.update({where:{waId},data:{decision:'REVIEW'}});
  await runtime.setPolicy(waId,'APPROVED');
  const approval=await prisma.chatJob.findUniqueOrThrow({where:{id:`approve:${c.id}`}});assert.equal(approval.status,'PENDING');
  internal.assess=async()=>({shouldReply:true,messageId:(await prisma.message.findUniqueOrThrow({where:{providerMessageId:'needs-approval'}})).id});
  await internal.runJob(approval);assert.equal(replies,2);
 }finally{await prisma.message.deleteMany({where:{conversation:{contact:{waId}}}});await prisma.conversation.deleteMany({where:{contact:{waId}}});await prisma.contact.deleteMany({where:{waId}});await prisma.numberPolicy.deleteMany({where:{waId}});await prisma.$disconnect();await rm(directory,{recursive:true,force:true})}
});

test("WhatsApp notifications persist on ingestion and follow inbox moderation, cycles and recipient preferences", { skip: !url }, async () => {
  process.env.DATABASE_URL = url!;
  const { prisma } = await import("../src/infrastructure/database/prisma.js");
  const { ChatRuntime } = await import("../src/infrastructure/chat/ChatRuntime.js");
  const { PrismaContactRepository } = await import("../src/infrastructure/repositories/PrismaContactRepository.js");
  const { PrismaInquiryRepository } = await import("../src/infrastructure/repositories/PrismaInquiryRepository.js");
  const { PrismaIncomingNotificationRepository } = await import("../src/infrastructure/repositories/PrismaIncomingNotificationRepository.js");
  const { PrismaNotificationRepository } = await import("../src/infrastructure/repositories/PrismaNotificationRepository.js");
  const { IncomingNotificationApplicationService } = await import("../src/application/services/IncomingNotificationApplicationService.js");
  const { NotificationApplicationService } = await import("../src/application/services/NotificationApplicationService.js");
  const { InquiryStatus } = await import("../src/domain/enums/InquiryStatus.js");
  const recipients = [
    { phone: "525500000001", firstMessage: true, newProspect: true },
    { phone: "525500000002", firstMessage: true, newProspect: false },
    { phone: "525500000003", firstMessage: false, newProspect: true },
    { phone: "525500000004", firstMessage: false, newProspect: false }
  ];
  const reviewWaId = "525500000005";
  const blockedWaId = "525500000006";
  const autoWaId = "5215500000002";
  const interruptedWaId = "525500000007";
  const phones = [reviewWaId, blockedWaId, autoWaId, interruptedWaId];
  const sent: Array<{ toWaId: string; templateName: string; bodyParameters: string[] }> = [];
  const replies: string[] = [];
  const assessments: string[] = [];
  let decision = "RELEVANT";
  const repo = new PrismaIncomingNotificationRepository("");
  const alerts = new IncomingNotificationApplicationService(repo, {
    sendTemplate: async (payload) => { sent.push(payload); return { id: `wamid-${sent.length}` }; }
  }, () => true, (type) => ({ name: type === "firstMessage" ? "aviso_mensaje" : "aviso_calificacion", languageCode: "es_MX" }));
  const leadNotifications = new NotificationApplicationService(new PrismaNotificationRepository(), {} as any, {} as any, alerts);
  const contacts = {
    upsert: async (data: { waId: string; fullName: string; phoneE164: string }) =>
      prisma.contact.upsert({ where: { waId: data.waId }, create: data, update: {} }),
    isDeleting: () => false,
    withConversationActivity: async (_id: string, work: () => Promise<void>) => work()
  };
  const runtime = new ChatRuntime({} as any, contacts as any, {
    processSavedIncoming: async (_provider: unknown, incoming: { waId: string }) => { replies.push(incoming.waId); }
  } as any, {} as any, { conversationUpdated: () => {} } as any, alerts);
  const internal = runtime as any;
  internal.assess = async (_instructions: string, context: Array<{text?: string}>) => {
    assessments.push(context[0].text ?? "");
    return { decision, reason: "synthetic" };
  };
  const drain = () => alerts.dispatchPending(contacts.withConversationActivity);
  const incoming = (id: string, waId: string, name: string, document = false) => ({
    entry: [{ changes: [{ value: {
      contacts: [{ wa_id: waId, profile: { name } }],
      messages: [{ id, from: waId, ...(document
        ? { type: "document", document: { id: `media-${id}`, filename: "archivo.pdf", mime_type: "application/pdf" } }
        : { type: "text", text: { body: "Mensaje de prueba" } }) }]
    } }] }]
  });
  const getMessage = (providerMessageId: string) => prisma.message.findUniqueOrThrow({ where: { providerMessageId }, include: {
    incomingNotifications: true, attachments: true, conversation: true
  } });
  const run = async (id: string) => internal.runJob(await prisma.chatJob.findUniqueOrThrow({ where: { id: `in:${id}` } }));

  try {
    await repo.saveSettings({ recipients });
    await drain();
    assert.equal(sent.length, 0);

    const duplicate = incoming("notice-auto", autoWaId, "Rebeca Ríos");
    await Promise.all([runtime.ingest(duplicate), runtime.ingest(duplicate)]);
    const auto = await getMessage("notice-auto");
    assert.equal(await prisma.conversation.count({ where: { contactId: auto.conversation.contactId } }), 1);
    assert.deepEqual(auto.incomingNotifications.map(({ recipient, status }) => [recipient, status]), [["525500000001", "WAITING"]]);
    await drain();
    assert.equal(sent.length, 0);
    await run("notice-auto");
    await drain();
    assert.deepEqual(sent.map(({ toWaId, bodyParameters }) => [toWaId, bodyParameters]), [["525500000001", ["Prospecto · Rebeca Ríos", "+525500000002"]]]);
    assert.deepEqual(replies, [autoWaId]);

    await runtime.ingest(incoming("notice-review", reviewWaId, "Empresa de prueba"));
    decision = "PROMOTION";
    await run("notice-review");
    await drain();
    assert.equal((await runtime.state((await getMessage("notice-review")).conversationId)).policy.decision, "REVIEW");
    assert.deepEqual(sent.slice(1).map(item => item.bodyParameters), Array(2).fill(["Por revisar · Empresa de prueba", `+${reviewWaId}`]));

    await runtime.setPolicy(blockedWaId, "BLOCKED");
    const blockedWebhook = incoming("notice-blocked-file", blockedWaId, "Contacto bloqueado", true);
    await runtime.ingest(blockedWebhook);
    await runtime.ingest(blockedWebhook);
    const blocked = await getMessage("notice-blocked-file");
    assert.equal(blocked.attachments.length, 1);
    assert.equal(blocked.incomingNotifications.length, 2);
    assert.equal(await prisma.chatJob.count({ where: { conversationId: blocked.conversationId } }), 0);
    await drain();
    assert.deepEqual(sent.slice(3).map(item => item.bodyParameters), Array(2).fill(["Bloqueado · Contacto bloqueado", `+${blockedWaId}`]));
    assert.equal(assessments.length, 2);
    assert.deepEqual(replies, [autoWaId]);
    assert.ok(sent.every(item => item.templateName === "aviso_mensaje"));

    const inquiries = new PrismaInquiryRepository();
    const inquiry = await inquiries.createOpen({ contactId: auto.conversation.contactId, conversationId: auto.conversationId, folio: "CM-NEW" });
    await runtime.ingest(incoming("notice-same-cycle", autoWaId, "Rebeca Ríos"));
    assert.deepEqual((await getMessage("notice-same-cycle")).incomingNotifications, []);
    await inquiries.updateStatus(inquiry.id, InquiryStatus.CLOSED);
    const payload = {
      inquiryId: inquiry.id, folio: inquiry.folio, fullName: "Rebeca Ríos", phoneE164: "+525500000002",
      email: "rebecca@example.com", mainNeed: "Consulta fiscal", recommendedPlan: "Asesoría fiscal"
    };
    await Promise.all([leadNotifications.notifyOwnerLeadTemplate(payload), leadNotifications.notifyOwnerLeadTemplate(payload)]);
    assert.deepEqual(sent.slice(5).map(item => item.toWaId).sort(), ["525500000001", "525500000003"]);
    for (const item of sent.slice(5)) {
      assert.equal(item.templateName, "aviso_calificacion");
      assert.deepEqual(item.bodyParameters, [payload.folio, payload.fullName, payload.phoneE164, payload.email, payload.mainNeed, payload.recommendedPlan]);
    }
    const events = await prisma.notificationEvent.findMany({ where: { inquiryId: inquiry.id } });
    assert.equal(events.length, 2);
    assert.ok(events.every(item => item.sentAt));

    await runtime.ingest(incoming("notice-new-cycle", autoWaId, "Rebeca Ríos"));
    assert.equal((await getMessage("notice-new-cycle")).incomingNotifications.length, 1);
    await runtime.setPolicy(autoWaId, "BLOCKED");
    await drain();
    assert.deepEqual(sent.at(-1)?.bodyParameters, ["Bloqueado · Rebeca Ríos", "+525500000002"]);
    assert.equal((await prisma.chatJob.findUniqueOrThrow({ where: { id: "in:notice-new-cycle" } })).status, "CANCELLED");
    assert.deepEqual(replies, [autoWaId]);

    await runtime.ingest(incoming("notice-interrupted", interruptedWaId, "Contacto pendiente"));
    await prisma.chatJob.update({ where: { id: "in:notice-interrupted" }, data: { status: "FAILED" } });
    assert.ok((await getMessage("notice-interrupted")).incomingNotifications.every(item => item.status === "WAITING"));
    await drain();
    assert.ok((await getMessage("notice-interrupted")).incomingNotifications.every(item => item.status === "SENT"));
    assert.deepEqual(sent.at(-1)?.bodyParameters, ["Prospecto · Contacto pendiente", `+${interruptedWaId}`]);
    assert.deepEqual(replies, [autoWaId]);
  } finally {
    for (const contact of await prisma.contact.findMany({ where: { waId: { in: phones } } })) {
      await new PrismaContactRepository().deleteWithRelations(contact.id);
    }
    await prisma.numberPolicy.deleteMany({ where: { waId: { in: phones } } });
    await repo.saveSettings({ recipients: [] });
    await prisma.$disconnect();
  }
});
