// Test doubles for the Workers runtime (Node has no Durable Objects): an in-memory Gate backed by the real
// GateCore + Gate class, a recording Room namespace, and a fake WebSocketPair.
import type { Env } from './config';
import { Gate } from './gate';

export function fakeStorage() {
  const m = new Map<string, unknown>();
  const alarms: number[] = [];
  return { get: async <T>(k: string) => m.get(k) as T | undefined, put: async (k: string, v: unknown) => void m.set(k, structuredClone(v)), setAlarm: async (t: number) => void alarms.push(t), alarms, m };
}

export function fakeCtx() {
  const storage = fakeStorage();
  const pending: Promise<unknown>[] = [];
  return { ctx: { storage, waitUntil: (p: Promise<unknown>) => void pending.push(p) } as unknown as DurableObjectState, storage, flush: () => Promise.all(pending.splice(0)) };
}

/** A GATE namespace whose single instance is the real Gate class over in-memory storage. */
export function fakeGateNamespace(env: Partial<Env>) {
  const { ctx } = fakeCtx();
  const gate = new Gate(ctx, env as Env);
  const calls: string[] = [];
  const ns = {
    idFromName: (n: string) => n,
    get: () => ({
      fetch: async (_url: string, init: RequestInit) => {
        calls.push(String(init.body));
        return gate.fetch(new Request('https://gate/', init));
      },
    }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, calls };
}

/** A ROOM namespace that records forwarded requests and emulates the Workers-only 101 status. */
export function fakeRoomNamespace() {
  const forwarded: { room: string; headers: Headers; url: string }[] = [];
  const ns = {
    idFromName: (n: string) => n,
    get: (id: string) => ({
      fetch: async (req: Request) => {
        forwarded.push({ room: id, headers: new Headers(req.headers), url: req.url });
        return req.headers.has('Upgrade') ? { status: 101 } as Response : new Response('room reached');
      },
    }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, forwarded };
}

export class FakeSocket {
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;
  private listeners = new Map<string, ((e: unknown) => void)[]>();
  accepted = false;
  accept(): void {
    this.accepted = true;
  }
  addEventListener(type: string, cb: (e: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), cb]);
  }
  send(m: string): void {
    if (this.closed) throw new Error('closed');
    this.sent.push(m);
  }
  close(code?: number, reason?: string): void {
    if (this.closed) return;
    this.closed = { code, reason };
    for (const cb of this.listeners.get('close') ?? []) cb({});
  }
  /** Deliver a message as if the client sent it. */
  receive(data: unknown): void {
    for (const cb of this.listeners.get('message') ?? []) cb({ data });
  }
  /** Parsed JSON messages the server sent, optionally filtered by type. */
  got(type?: string): { t: string; [k: string]: unknown }[] {
    const all = this.sent.map((s) => JSON.parse(s) as { t: string });
    return type ? all.filter((m) => m.t === type) : all;
  }
}

/** Install a WebSocketPair whose server ends are collected, so Room.open() can run in Node. */
export function installFakeWebSocketPair(): { servers: FakeSocket[] } {
  const servers: FakeSocket[] = [];
  (globalThis as unknown as { WebSocketPair: unknown }).WebSocketPair = class {
    0 = new FakeSocket();
    1 = new FakeSocket();
    constructor() {
      servers.push(this[1]);
    }
  };
  return { servers };
}
