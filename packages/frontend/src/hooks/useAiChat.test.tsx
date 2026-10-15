// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { useAiChat } from './useAiChat';
import { useAiChatStore } from '../stores/aiChatStore';
import { useUiStore } from '../stores/uiStore';
const client = vi.hoisted(()=>({mutation:vi.fn(),action:vi.fn()}));
vi.mock('convex/react',()=>({useConvex:()=>client}));
vi.mock('@convex-dev/auth/react',()=>({useAuthToken:()=> 'test'}));
beforeEach(()=>{
 client.mutation.mockReset().mockResolvedValue({}); client.action.mockReset();
 useAiChatStore.setState({messages:[],isLoading:false,conversationId:'conversation'});
 useUiStore.setState({selectedThreadId:null,selectedAccountId:null,composeContext:null});
});
afterEach(()=>{cleanup();vi.unstubAllGlobals();});
function stream(events:unknown[]) {
 const body=events.map(event=>`data: ${JSON.stringify(event)}\n\n`).join('');
 vi.stubGlobal('fetch',vi.fn().mockResolvedValue(new Response(body,{headers:{'Content-Type':'text/event-stream'}})));
}
it('shows and saves the provider billing explanation without retrying or discarding partial text',async()=>{
 stream([{type:'text_delta',data:{text:'Here is what I found.'}},{type:'error',data:{code:'billing',message:'Orbi is out of API credits. Ask the owner to top up.'}}]);
 const {result}=renderHook(()=>useAiChat());
 await act(()=>result.current.sendMessage('Draft a reply'));
 const answer=useAiChatStore.getState().messages.at(-1)!;
 expect(answer.content).toContain('Here is what I found.');
 expect(answer.content).toContain('out of API credits');
 expect(answer.content).not.toContain('Streaming was interrupted');
 expect(client.action).not.toHaveBeenCalled();
 expect(client.mutation.mock.calls.some(([,args])=>args.role==='assistant' && args.content===answer.content)).toBe(true);
 expect(useAiChatStore.getState().isLoading).toBe(false);
});
it('keeps daily budget errors actionable and does not retry them',async()=>{
 stream([{type:'error',data:{code:'daily_budget_exceeded',message:'Daily budget reached. Try tomorrow.'}},{type:'done'}]);
 const {result}=renderHook(()=>useAiChat());await act(()=>result.current.sendMessage('Help'));
 expect(useAiChatStore.getState().messages.at(-1)?.content).toBe('Daily budget reached. Try tomorrow.');
 expect(client.action).not.toHaveBeenCalled();
});
it('finishes normal responses without an error notice',async()=>{
 stream([{type:'text_delta',data:{text:'Your reply is ready.'}},{type:'done'}]);
 const {result}=renderHook(()=>useAiChat());await act(()=>result.current.sendMessage('Help'));
 expect(useAiChatStore.getState().messages.at(-1)?.content).toBe('Your reply is ready.');
});
it('preserves buffered text when an unclassified stream error occurs and does not automatically retry',async()=>{
 stream([{type:'text_delta',data:{text:'A partial reply worth keeping.'}},{type:'error',data:{message:'Provider failed'}}]);
 const {result}=renderHook(()=>useAiChat());await act(()=>result.current.sendMessage('Help'));
 expect(useAiChatStore.getState().messages.at(-1)?.content).toContain('A partial reply worth keeping.');
 expect(useAiChatStore.getState().messages.at(-1)?.content).toContain('couldn’t finish');
 expect(client.action).not.toHaveBeenCalled();
});
