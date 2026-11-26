import type { MutationCtx } from '../_generated/server';
import type { Doc } from '../_generated/dataModel';
import { internal } from '../_generated/api';

export const WEBHOOK_INBOX='bryce@choquer.agency';
export const WEBHOOK_URL='https://api2.cursor.sh/automations/webhook/cf6c7167-734e-5264-9569-eae6e9a9b9fb';
function address(value:unknown):string{
 if(typeof value==='string')return value;
 if(!value||typeof value!=='object')return '';
 const a=value as {name?:unknown;email?:unknown};
 if(typeof a.email!=='string')return '';
 return typeof a.name==='string'&&a.name?`${a.name} <${a.email}>`:a.email;
}
export function incomingWebhookPayload(account:Pick<Doc<'mailAccounts'>,'provider'|'email'|'aliases'>,email:Pick<Doc<'emails'>,'providerMessageId'|'labels'|'isDraft'|'fromAddress'|'fromName'|'toAddresses'|'subject'|'snippet'|'receivedAt'>,threadId:string,bodyText?:string,bodyHtml?:string){
 if(account.provider!=='GMAIL'||account.email.toLowerCase()!==WEBHOOK_INBOX)return null;
 if(email.isDraft||email.labels.includes('SENT')||email.labels.includes('DRAFT'))return null;
 const own=new Set([account.email,...(account.aliases??[])].map(a=>a.toLowerCase()));
 if(own.has(email.fromAddress.toLowerCase()))return null;
 const text=bodyText||bodyHtml?.replace(/<style[^>]*>[\s\S]*?<\/style>/gi,'').replace(/<script[^>]*>[\s\S]*?<\/script>/gi,'').replace(/<[^>]+>/g,' ').replace(/&nbsp;/g,' ').replace(/&amp;/g,'&')||email.snippet||'';
 return {inbox:WEBHOOK_INBOX,messageId:email.providerMessageId,threadId,from:email.fromName?`${email.fromName} <${email.fromAddress}>`:email.fromAddress,to:Array.isArray(email.toAddresses)?email.toAddresses.map(address).filter(Boolean).join(', '):address(email.toAddresses),subject:email.subject,snippet:text.slice(0,300),receivedAt:new Date(email.receivedAt).toISOString()};
}
export async function enqueueIncomingWebhook(ctx:MutationCtx,email:Doc<'emails'>,bodyText?:string,bodyHtml?:string){
 const config=await ctx.db.query('incomingWebhookConfig').withIndex('by_inbox',q=>q.eq('inbox',WEBHOOK_INBOX)).unique();
 if(!config?.enabled||email.receivedAt<config.enabledAt)return;
 const account=await ctx.db.get(email.accountId),thread=await ctx.db.get(email.threadId);
 if(!account||!thread)return;
 const payload=incomingWebhookPayload(account,email,thread.providerThreadId,bodyText,bodyHtml);
 if(!payload)return;
 const existing=await ctx.db.query('incomingWebhookDeliveries').withIndex('by_message',q=>q.eq('inbox',WEBHOOK_INBOX).eq('messageId',email.providerMessageId)).unique();
 if(existing)return;
 const id=await ctx.db.insert('incomingWebhookDeliveries',{inbox:WEBHOOK_INBOX,messageId:email.providerMessageId,payload,status:'queued',queuedAt:Date.now()});
 await ctx.scheduler.runAfter(0,internal.incomingWebhook.deliver,{id});
}
