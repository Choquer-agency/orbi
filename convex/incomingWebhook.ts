import { v } from 'convex/values';
import { internalAction,internalMutation,internalQuery } from './_generated/server';
import { internal } from './_generated/api';
import { WEBHOOK_INBOX,WEBHOOK_URL } from './lib/incomingWebhook';

export const configure=internalMutation({args:{enabled:v.boolean()},handler:async(ctx,{enabled})=>{
 if(enabled&&!process.env.CURSOR_INBOUND_WEBHOOK_BEARER?.trim())throw Error('Configure CURSOR_INBOUND_WEBHOOK_BEARER before activation');
 const existing=await ctx.db.query('incomingWebhookConfig').withIndex('by_inbox',q=>q.eq('inbox',WEBHOOK_INBOX)).unique();
 if(existing){const enabledAt=existing.enabled?existing.enabledAt:Date.now();await ctx.db.patch(existing._id,{enabled,enabledAt});return {enabled,enabledAt};}
 const enabledAt=Date.now();await ctx.db.insert('incomingWebhookConfig',{inbox:WEBHOOK_INBOX,enabled,enabledAt});return {enabled,enabledAt};
}});
export const claim=internalMutation({args:{id:v.id('incomingWebhookDeliveries')},handler:async(ctx,{id})=>{
 const row=await ctx.db.get(id);if(!row||row.status!=='queued')return null;
 const config=await ctx.db.query('incomingWebhookConfig').withIndex('by_inbox',q=>q.eq('inbox',row.inbox)).unique();
 if(!config?.enabled){await ctx.db.patch(id,{status:'failed',failure:'Webhook disabled',finishedAt:Date.now()});return null;}
 // A durable pre-send claim prevents duplicate POSTs, including after action restarts.
 await ctx.db.patch(id,{status:'attempting',attemptedAt:Date.now()});return row.payload;
}});
export const finish=internalMutation({args:{id:v.id('incomingWebhookDeliveries'),httpStatus:v.optional(v.number()),failure:v.optional(v.string())},handler:async(ctx,args)=>{
 await ctx.db.patch(args.id,{status:args.failure?'failed':'delivered',httpStatus:args.httpStatus,failure:args.failure,finishedAt:Date.now()});
}});
export const deliver=internalAction({args:{id:v.id('incomingWebhookDeliveries')},handler:async(ctx,{id})=>{
 const payload=await ctx.runMutation(internal.incomingWebhook.claim,{id});if(!payload)return;
 const secret=process.env.CURSOR_INBOUND_WEBHOOK_BEARER?.trim();
 if(!secret){await ctx.runMutation(internal.incomingWebhook.finish,{id,failure:'Webhook secret missing'});return;}
 try{
  const response=await fetch(WEBHOOK_URL,{method:'POST',redirect:'error',signal:AbortSignal.timeout(20000),headers:{'Content-Type':'application/json',Authorization:'Bearer '+secret,'Idempotency-Key':'gmail:'+payload.inbox+':'+payload.messageId},body:JSON.stringify(payload)});
  await ctx.runMutation(internal.incomingWebhook.finish,{id,httpStatus:response.status,...(!response.ok?{failure:'Webhook returned HTTP '+response.status}:{})});
 }catch{await ctx.runMutation(internal.incomingWebhook.finish,{id,failure:'Webhook request failed or timed out; not automatically retried to avoid duplicate automation runs'});}
}});
export const status=internalQuery({args:{},handler:async ctx=>({
 config:await ctx.db.query('incomingWebhookConfig').withIndex('by_inbox',q=>q.eq('inbox',WEBHOOK_INBOX)).unique(),
 recent:await ctx.db.query('incomingWebhookDeliveries').order('desc').take(20),
})});
