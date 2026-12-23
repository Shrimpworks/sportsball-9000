import { expect, it } from 'vitest';
import { DelayedTransport } from './delayed-transport';
import { send } from './protocol';

const hello = send({ t: 'hello', room: 'ABCDE', role: 'host', simVersion: 'v1', token: 'tok-host' });
const ready = send({ t: 'ready', ready: true });
const ping = send({ t: 'ping', ts: 0 });

function setup(lossRate: number) {
  const wire: string[] = [];
  const scheduled: Array<() => void> = [];
  const transport = new DelayedTransport({
    kind: 'fake', send: m => wire.push(m), onMessage() {}, onClose() {}, close() {},
  }, { oneWayMs: 20, jitterMs: 15, lossRate }, fn => scheduled.push(fn));
  transport.send(hello);
  transport.send(ready);
  transport.send(ping);
  return { wire, transport, flush: () => scheduled.reverse().forEach(fn => fn()) };
}

it('preserves the first hello even when later timers fire first', () => {
  const t = setup(0);
  t.flush();
  expect(t.wire).toEqual([hello, ping, ready]);
});

it('preserves the first hello while applying simulated loss to other messages', () => {
  const t = setup(1);
  t.flush();
  expect(t.wire).toEqual([hello]);
});

it('cancels pending deliveries on close', () => {
  const t = setup(0);
  t.transport.close();
  t.flush();
  expect(t.wire).toEqual([]);
});
