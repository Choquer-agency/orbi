/// <reference types="vite/client" />
import { convexTest } from 'convex-test';
import { beforeEach,afterEach,describe,it,expect,vi } from 'vitest';
import schema from './schema';
import { internal } from './_generated/api';
import { incomingWebhookPayload,WEBHOOK_INBOX,WEBHOOK_URL } from './lib/incomingWebhook';
const modules=import.meta.glob('./**/*.ts');
async function fixture(){
 const t=convexTest(schema,modules);
 const ids=await t.run(async ctx=>{
  const userId=await ctx.db.insert('users',{email:WEBHOOK_INBOX});
  const accountId=await ctx.db.insert('mailAccounts',{userId,email:WEBHOOK_INBOX,provider:'GMAIL',accessToken:'test',isActive:true,scopes:[],historicalSyncStatus:'COMPLETED'});
  const threadId=await ctx.db.insert('threads',{accountId,providerThreadId:'gmail-thread',subject:'Hello',isRead:false,isStarred:false,isArchived:false,isTrashed:false,labels:['INBOX'],participantEmails:[],messageCount:1,lastMessageAt:Date.now()});
  return {accountId,threadId};
 });
 await t.mutation(internal.incomingWebhook.configure,{enabled:true});
 const args={...ids,providerMessageId:'gmail-message',references:[],fromAddress:'client@example.test',fromName:'Client',toAddresses:[{name:'Bryce',email:WEBHOOK_INBOX}],subject:'New question',bodyText:'Hello '.repeat(100),isRead:false,isStarred:false,isDraft:false,labels:['INBOX','UNREAD'],hasAttachments:false,receivedAt:Date.now()+1};
 return {t,args};
}
beforeEach(()=>vi.stubEnv('CURSOR_INBOUND_WEBHOOK_BEARER','private-test-value'));
afterEach(()=>{vi.unstubAllEnvs();vi.unstubAllGlobals();});
describe('new incoming Gmail webhook',()=>{
 it('enqueues exactly once on insert, including duplicate sync and metadata updates',async()=>{
  const {t,args}=await fixture();await t.mutation(internal.sync.gmailData._upsertEmail,args);await t.mutation(internal.sync.gmailData._upsertEmail,args);await t.mutation(internal.sync.gmailData._upsertEmail,{...args,isRead:true});
  const rows=(await t.query(internal.incomingWebhook.status,{})).recent;expect(rows).toHaveLength(1);
  expect(rows[0].payload).toEqual({inbox:WEBHOOK_INBOX,messageId:'gmail-message',threadId:'gmail-thread',from:'Client <client@example.test>',to:`Bryce <${WEBHOOK_INBOX}>`,subject:'New question',snippet:args.bodyText.slice(0,300),receivedAt:new Date(args.receivedAt).toISOString()});
 });
 it.each(['sent','draft','historical','self','other-mailbox'])('does not enqueue %s mail',async kind=>{
  const {t,args}=await fixture();
  if(kind==='sent')args.labels=['SENT'];if(kind==='draft'){args.isDraft=true;args.labels=['DRAFT'];}if(kind==='historical')args.receivedAt=1;if(kind==='self')args.fromAddress=WEBHOOK_INBOX;
  if(kind==='other-mailbox')await t.run(ctx=>ctx.db.patch(args.accountId,{email:'another@example.test'}));
  await t.mutation(internal.sync.gmailData._upsertEmail,args);expect((await t.query(internal.incomingWebhook.status,{})).recent).toEqual([]);
 });
 it('does not enqueue when disabled',async()=>{
  const {t,args}=await fixture();await t.mutation(internal.incomingWebhook.configure,{enabled:false});await t.mutation(internal.sync.gmailData._upsertEmail,args);expect((await t.query(internal.incomingWebhook.status,{})).recent).toEqual([]);
 });
 it('POSTs exactly the requested payload with authentication and cannot run twice',async()=>{
  const {t,args}=await fixture();await t.mutation(internal.sync.gmailData._upsertEmail,args);const row=(await t.query(internal.incomingWebhook.status,{})).recent[0];
  const fetch=vi.fn().mockResolvedValue(new Response('',{status:200}));vi.stubGlobal('fetch',fetch);
  await t.action(internal.incomingWebhook.deliver,{id:row._id});await t.action(internal.incomingWebhook.deliver,{id:row._id});
  expect(fetch).toHaveBeenCalledTimes(1);const [url,options]=fetch.mock.calls[0];expect(url).toBe(WEBHOOK_URL);expect(options.method).toBe('POST');expect(options.headers.Authorization).toBe('Bearer private-test-value');expect(options.headers['Content-Type']).toBe('application/json');expect(JSON.parse(options.body)).toEqual(row.payload);
  expect((await t.query(internal.incomingWebhook.status,{})).recent[0].status).toBe('delivered');
 });
 it('records ambiguous network failures without another POST',async()=>{
  const {t,args}=await fixture();await t.mutation(internal.sync.gmailData._upsertEmail,args);const row=(await t.query(internal.incomingWebhook.status,{})).recent[0];
  const fetch=vi.fn().mockRejectedValue(new Error('network failure'));vi.stubGlobal('fetch',fetch);
  await t.action(internal.incomingWebhook.deliver,{id:row._id});await t.action(internal.incomingWebhook.deliver,{id:row._id});expect(fetch).toHaveBeenCalledTimes(1);expect((await t.query(internal.incomingWebhook.status,{})).recent[0].status).toBe('failed');
 });
 it('requires a secret before enabling and excludes outbound aliases',async()=>{
  const {t}=await fixture();vi.stubEnv('CURSOR_INBOUND_WEBHOOK_BEARER','');await expect(t.mutation(internal.incomingWebhook.configure,{enabled:true})).rejects.toThrow('Configure');
  expect(incomingWebhookPayload({provider:'GMAIL',email:WEBHOOK_INBOX,aliases:['alias@example.test']},{providerMessageId:'1',labels:[],isDraft:false,fromAddress:'alias@example.test',toAddresses:[],subject:'',receivedAt:0},'thread')).toBeNull();
 });
});
