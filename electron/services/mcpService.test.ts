import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import net from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const retrieval = vi.hoisted(() => vi.fn());
const account = vi.hoisted(() => ({ value: 'fixture-account' }));
const sync = vi.hoisted(() => vi.fn())
vi.mock('./searchRetrieval', () => ({ retrieveIndexedMessages: retrieval, lastIndexCommit:()=>15000, syncSearchIndex:sync }));

vi.mock("./config", () => ({
  ConfigService: {
    getInstance: () => ({ get: () => "private-test-token", getMyWxidCleaned: () => account.value, set: vi.fn() }),
  },
}));
vi.mock("./chatService", () => ({ chatService: {
  getSessions: async () => ({success:true,sessions:['b','a','c'].map(username=>({username,lastTimestamp:username==='c'?20:10}))}),
  getMessages: async (_id:string,offset:number) => ({success:true,messages:[{localType:25769803825,createTime:15}],hasMore:offset===0,nextOffset:offset+7}),
  enrichSessionsContactInfo: async () => ({success:true,contacts:{a:{displayName:'A'}}}),
} }));
vi.mock("./weBotRegistry", () => ({ getWeBotService: () => null }));
vi.mock("./snsService", () => ({ snsService: {} }));
vi.mock("./analyticsService", () => ({ analyticsService: {
  getContactRankings:async (limit:number)=>({success:true,data:Array.from({length:Math.min(305,limit)},(_,i)=>({username:String(i),lastMessageTime:18}))})
} }));
vi.mock("./groupAnalyticsService", () => ({ groupAnalyticsService: {
  getGroupMembers:async()=>({success:true,data:[{username:'a'}]}),
  getGroupMembersPanelData:async()=>({success:true,data:[]})
} }));

import { mcpService } from "./mcpService";

describe("MCP HTTP session and origin rejection", () => {
  let url: string;
  beforeAll(async () => {
    const reservation = net.createServer();
    await new Promise<void>((resolve) =>
      reservation.listen(0, "127.0.0.1", resolve),
    );
    const port = (reservation.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => reservation.close(() => resolve()));
    expect((await mcpService.start(port, "127.0.0.1")).success).toBe(true);
    url = `http://127.0.0.1:${port}/mcp`;
  });
  afterAll(async () => {
    await mcpService.stop();
  });

  it.each([undefined, "Bearer incorrect-token"])(
    "rejects missing or incorrect authentication (%s)",
    async (authorization) => {
      const response = await fetch(url, {
        headers: {
          ...(authorization ? { Authorization: authorization } : {}),
          Accept: "text/event-stream",
        },
        signal: AbortSignal.timeout(5000),
      });
      expect(response.status).toBe(401);
      await response.text();
    },
  );

  it.each(["POST", "GET", "DELETE"])(
    "returns 404 for an unknown session on %s",
    async (method) => {
      const response = await fetch(url, {
        method,
        headers: {
          Authorization: "Bearer private-test-token",
          "mcp-session-id": "expired-session",
          Accept: "application/json, text/event-stream",
        },
        signal: AbortSignal.timeout(5000),
      });
      expect(response.status).toBe(404);
      await response.text();
    },
  );

  it("rejects a foreign browser Origin even with a valid token", async () => {
    const response = await fetch(url, {
      headers: {
        Authorization: "Bearer private-test-token",
        Origin: "https://untrusted.example",
        Accept: "text/event-stream",
      },
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(403);
    await response.text();
  });

  it("requires a session ID when terminating a session", async () => {
    const response = await fetch(url, {
      method: "DELETE",
      headers: { Authorization: "Bearer private-test-token" },
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(400);
    await response.text();
  });

  it("returns 404 after a real client terminates its initialized session", async () => {
    const client = new Client({
      name: "private-session-test",
      version: "1.0.0",
    });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: "Bearer private-test-token" } },
    });
    try {
      await client.connect(transport);
      const id = transport.sessionId;
      expect(id).toBeTruthy();
      await transport.terminateSession();
      const response = await fetch(url, {
        headers: {
          Authorization: "Bearer private-test-token",
          "mcp-session-id": id!,
          Accept: "text/event-stream",
        },
        signal: AbortSignal.timeout(5000),
      });
      expect(response.status).toBe(404);
      await response.text();
    } finally {
      await client.close();
    }
  });

  it("accepts its own Origin before applying session validation", async () => {
    const response = await fetch(url, {
      method: "DELETE",
      headers: {
        Authorization: "Bearer private-test-token",
        Origin: new URL(url).origin,
      },
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(400);
    await response.text();
  });

  it('provides Evernight paging and completed synchronization over Streamable HTTP', async () => {
    const client = new Client({name:'evernight',version:'0.5.2'})
    const transport = new StreamableHTTPClientTransport(new URL(url),{ requestInit:{headers:{Authorization:'Bearer private-test-token'}} })
    try {
      await client.connect(transport)
      const call = async (name:string,args:Record<string,unknown>)=>{
        const result = await client.callTool({name,arguments:args})
        expect(result.isError).not.toBe(true)
        const value = JSON.parse((result.content as {text:string}[])[0].text)
        expect(value).toHaveProperty('lastSyncedAt')
        return value
      }
      const first = await call('list_sessions',{limit:2})
      expect(first.sessions.map((s:{username:string})=>s.username)).toEqual(['c','a'])
      expect(await call('list_sessions',{cursor:first.nextCursor})).toMatchObject({sessions:[{username:'b'}],nextCursor:null})
      expect(await call('get_messages',{sessionId:'a'})).toMatchObject({nextOffset:7,messages:[{localType:25769803825,typeName:'file',timestamp:'1970-01-01T00:00:15.000Z'}]})
      expect((await call('get_messages',{sessionId:'a',offset:7})).nextOffset).toBeNull()
      expect((await call('get_contact_rankings',{offset:250,limit:50})).nextOffset).toBe(300)
      expect((await call('get_contact_rankings',{offset:300})).data).toHaveLength(5)
      await call('get_contacts',{usernames:['a']})
      await call('get_group_members',{chatroomId:'a@chatroom'})
      let ready=false
      sync.mockImplementationOnce(async()=>{await new Promise(resolve=>setTimeout(resolve,20));ready=true})
      retrieval.mockImplementation(()=>({hits:ready?[{ts:21000,kind:'text',snippet:'new'}]:[],coverage:{indexedAt:ready?22000:15000,stale:!ready}}))
      expect(await call('search_messages',{keyword:'new'})).toMatchObject({hits:[],indexStale:true})
      expect(await call('search_messages',{keyword:'new',refresh:true})).toMatchObject({success:true,indexedThrough:'1970-01-01T00:00:22.000Z',messages:[{snippet:'new'}]})
      sync.mockRejectedValueOnce(Error('Snapshot unavailable'))
      expect(await call('search_messages',{keyword:'new',refresh:true})).toMatchObject({success:false,indexStale:true})
    } finally {await client.close()}
  })

  it('uses shared indexed retrieval and discloses coverage and index errors to administrator clients', async () => {
    const client = new Client({ name: 'indexed-admin-test', version: '1.0.0' });
    const transport = new StreamableHTTPClientTransport(new URL(url), {
      requestInit: { headers: { Authorization: 'Bearer private-test-token' } },
    });
    try {
      await client.connect(transport);
      const hit = { sessionId: 'fixture-chat', localId: '9007199254740993', db: 'shard.db', table: 'Msg_fixture' };
      retrieval.mockResolvedValueOnce({ hits: [hit], total: 1, cursor: null, truncated: false, elapsedMs: 1,
        coverage: { complete: false, stale: true, failedTables: ['Msg_failed'] } });
      const result = await client.callTool({ name: 'search_messages', arguments: { keyword: '项目 deadline', sessionId: 'fixture-chat', limit: 12 } });
      const value = JSON.parse((result.content as Array<{ text: string }>)[0].text);
      expect(retrieval).toHaveBeenLastCalledWith({ text: '项目 deadline', limit: 12, scope: { sessionIds: ['fixture-chat'] } });
      expect(value).toMatchObject({ success: true, hits: [hit], messages: [hit], coverage: { complete: false, stale: true, failedTables: ['Msg_failed'] } });
      retrieval.mockResolvedValueOnce({ hits: [], total: 0, cursor: null, elapsedMs: 0, truncated: false, error: 'Build the index first' });
      const unavailable = await client.callTool({ name: 'search_messages', arguments: { keyword: '项目' } });
      expect(JSON.parse((unavailable.content as Array<{ text: string }>)[0].text)).toMatchObject({ success: false, error: 'Build the index first', messages: [] });
      retrieval.mockImplementationOnce(async () => { account.value = 'another-account'; return { hits: [hit] }; });
      const changed = await client.callTool({ name: 'search_messages', arguments: { keyword: '项目' } });
      expect(JSON.parse((changed.content as Array<{ text: string }>)[0].text)).toMatchObject({ success: false, error: 'Account changed during search.', messages: [] });
    } finally { account.value = 'fixture-account'; await client.close(); }
  });
});
