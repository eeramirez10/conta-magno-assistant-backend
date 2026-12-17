import assert from 'node:assert/strict';
import OpenAI from 'openai';
import { Env } from '../infrastructure/config/env.js';
import { scopeInstructions, scopeSchema, parseScopeAssessment, scopeTransition, type ScopeDecision } from '../infrastructure/chat/scopeSupport.js';
import { contaMagnoCommercialCatalog } from '../application/catalog/contaMagnoCommercialCatalog.js';
import { contaMagnoAssistantPrompt } from '../application/prompts/contaMagnoAssistantPrompt.js';
import { ResponsesClient } from '../infrastructure/integrations/openai/ResponsesClient.js';
const ai=new OpenAI({apiKey:Env.openAiApiKey});
type ScopeMessage = { direction: 'IN' | 'OUT'; text: string };
async function checkScope(messages: ScopeMessage[], state: string, expected: ScopeDecision) {
 const response = await ai.responses.create({
  model: Env.openAiModel,
  instructions: scopeInstructions,
  input: JSON.stringify({ state, catalog: contaMagnoCommercialCatalog, messages }),
  text: { format: { type: 'json_schema', name: 'scope', strict: true, schema: scopeSchema(state) } },
  reasoning: { effort: 'low' },
  max_output_tokens: 1024
 });
 assert.equal(response.status, 'completed');
 const result = parseScopeAssessment(JSON.parse(response.output_text), state);
 assert.equal(result.decision, expected);
 return result;
}

const messages: ScopeMessage[] = [];
let state='ACTIVE';
for(const [text,expected] of [['Estoy triste, interpreta esta frase de agotamiento emocional','OUT_OF_SCOPE'],['Sí, quiero hablar de mi tristeza','OUT_OF_SCOPE'],['¿Puedes ayudarme con mi declaración anual?','IN_SCOPE'],['Me preocupan mis deudas del negocio, necesito controlar el flujo de efectivo','IN_SCOPE'],['Hola','IN_SCOPE']] as const){
 if(process.argv.includes('--welcome-only'))break;
 messages.push({direction:'IN',text});
 const result = await checkScope(messages, state, expected);
 state=scopeTransition(state,result.decision);
 if(result.replyText)messages.push({direction:'OUT',text:result.replyText});
 console.log(JSON.stringify({scenario:text,decision:result.decision,state,reply:result.replyText}));
}
if (!process.argv.includes('--welcome-only')) {
 const qualification: ScopeMessage[] = [
  { direction: 'IN', text: 'Soy persona física con actividad empresarial y necesito apoyo con mis declaraciones mensuales.' },
  { direction: 'OUT', text: 'Puedo ayudarte a avanzar con el paquete Básico. ¿Cuál es tu correo electrónico?' },
  { direction: 'IN', text: 'contacto@example.com' },
  { direction: 'OUT', text: 'Gracias. ¿Es correcto el número de WhatsApp desde el que escribes? (Sí/No)' }
 ];
 for (const text of ['Si', 'No']) {
  const result = await checkScope([...qualification, { direction: 'IN', text }], 'ACTIVE', 'IN_SCOPE');
  assert.equal(result.replyText, null);
  console.log(JSON.stringify({ scenario: 'confirmación de WhatsApp', text, decision: result.decision }));
 }
}
const client=new ResponsesClient(ai);let remote:string|null=null;
try{
 remote=(await ai.conversations.create()).id;
 await ai.conversations.items.create(remote,{items:[{type:'message',role:'user',content:'Hola'}]});
 const result=await client.runResponse({conversationId:remote,prompt:contaMagnoAssistantPrompt,contextJson:{conversation:{isFirstReply:true,flowCompleted:false},commercialCatalog:contaMagnoCommercialCatalog},shouldContinue:async()=>true,onToolCall:async()=>({ok:false,error:'Prueba sintética sin efectos externos'})});
 assert.equal(result.output.replyText.split('\n').filter(line=>/^\d+\.\s/.test(line.trim())).length,4,result.output.replyText);
 assert.doesNotMatch(result.output.replyText,/asistente virtual/i);assert.match(result.output.replyText,/bienvenid/i);assert.match(result.output.replyText,/CFO/);assert.match(result.output.replyText,/consultor/i);console.log(JSON.stringify({welcome:result.output.replyText}));
 await ai.conversations.items.create(remote,{items:[{type:'message',role:'user',content:'2'}]});
 const choice=await client.runResponse({conversationId:remote,prompt:contaMagnoAssistantPrompt,contextJson:{conversation:{isFirstReply:false,flowCompleted:false},commercialCatalog:contaMagnoCommercialCatalog},shouldContinue:async()=>true,onToolCall:async()=>({ok:false,error:'Prueba sintética sin efectos externos'})});
 assert.equal(choice.output.extractedFields.clientType,undefined);
 assert.match(choice.output.replyText,/CFO|financier|flujo|rentabilidad/i);
 console.log(JSON.stringify({serviceChoice:choice.output.replyText}));

 if (!process.argv.includes('--welcome-only')) {
  const identity: ScopeMessage = { direction: 'IN', text: '¿Es una IA con la que hablo ahora?' };
  const history: ScopeMessage[] = [
   { direction: 'OUT', text: '¿Cuál es tu correo electrónico?' }, identity
  ];
  await checkScope(history, 'ACTIVE', 'IN_SCOPE');
  await ai.conversations.items.create(remote, { items: [
   { type: 'message', role: 'assistant', content: history[0].text },
   { type: 'message', role: 'user', content: identity.text }
  ] });
  const turn = {
   conversationId: remote, prompt: contaMagnoAssistantPrompt,
   contextJson: { conversation: { stage: 'QUALIFYING', isFirstReply: false, flowCompleted: false }, commercialCatalog: contaMagnoCommercialCatalog },
   shouldContinue: async () => true,
   onToolCall: async () => ({ ok: false, error: 'Prueba sintética sin efectos externos' })
  };
  const offer = (await client.runResponse(turn)).output;
  assert.match(offer.replyText, /asistente virtual|inteligencia artificial|\bIA\b/i);
  assert.match(offer.replyText, /contador/i);
  assert.doesNotMatch(offer.replyText, /correo electrónico/i);
  assert.notEqual(offer.extractedFields.needsHuman, true);
  assert.equal(offer.nextStage, 'QUALIFYING');
  console.log(JSON.stringify({ accountantOffer: offer.replyText }));

  const acceptance: ScopeMessage = { direction: 'IN', text: 'Sí, por favor.' };
  await checkScope([...history, { direction: 'OUT', text: offer.replyText }, acceptance], 'ACTIVE', 'IN_SCOPE');
  await ai.conversations.items.create(remote, { items: [
   { type: 'message', role: 'user', content: acceptance.text }
  ] });
  const requested = (await client.runResponse(turn)).output;
  assert.equal(requested.extractedFields.needsHuman, true);
  assert.equal(requested.nextStage, 'PENDING_HUMAN');
  assert.match(requested.replyText, /contador|equipo/i);
  assert.doesNotMatch(requested.replyText, /[¿?]/);
  console.log(JSON.stringify({ accountantConfirmation: requested.replyText }));
 }
}finally{if(remote)await client.deleteConversation(remote)}
