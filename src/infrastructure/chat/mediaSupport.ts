import OpenAI from 'openai';
export function transcriptionModel(value = process.env.OPENAI_TRANSCRIPTION_MODEL): string {
 const setting = value?.trim();
 return !setting || ['OPENAI_TRANSCRIPTION_MODEL','$OPENAI_TRANSCRIPTION_MODEL','${OPENAI_TRANSCRIPTION_MODEL}'].includes(setting) ? 'gpt-transcribe' : setting;
}
const extensions: Record<string,string> = {'application/pdf':'pdf','image/png':'png','image/jpeg':'jpg','image/webp':'webp','application/msword':'doc','application/vnd.ms-excel':'xls','application/vnd.openxmlformats-officedocument.wordprocessingml.document':'docx','application/vnd.openxmlformats-officedocument.spreadsheetml.sheet':'xlsx','application/xml':'xml','text/csv':'csv','text/plain':'txt'};
export function uploadFilename(name: string, mime: string): string {
 const extension=extensions[mime];
 return !extension || name.toLowerCase().endsWith(`.${extension}`) ? name : `${name}.${extension}`;
}
export function mediaError(error: unknown): string {
 if (error instanceof OpenAI.APIError) {
  if(error.status===404) return 'OpenAI no pudo acceder al archivo o al modelo configurado. Revisa OPENAI_MODEL y OPENAI_TRANSCRIPTION_MODEL y reintenta.';
  return `No se pudo completar la lectura con OpenAI (HTTP ${error.status ?? 'desconocido'}). Reintenta el archivo.`;
 }
 return error instanceof Error ? error.message : 'No se pudo procesar el archivo';
}
export function trustedMediaUrl(value: string): URL {
 const url=new URL(value);
 if(url.protocol!=='https:' || url.username || url.password || !['facebook.com','fbcdn.net','fbsbx.com','whatsapp.net'].some(domain=>url.hostname===domain || url.hostname.endsWith(`.${domain}`))) throw new Error('Meta devolvió una URL de medios no permitida');
 return url;
}
