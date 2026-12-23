// WebSocket Transport (lead): browser side of the Cloudflare Durable Object relay. Implements the
// swappable Transport interface (a WebRTC data channel can replace it later). Sends made before the
// socket opens are queued. Delivery is whatever WebSocket gives (ordered, reliable); the sync layer
// does not rely on that.

import type { Transport } from './transport';

export class WebSocketTransport implements Transport {
  readonly kind = 'websocket';
  private ws: WebSocket;
  private queue: string[] = [];
  private onMsg: (m: string) => void = () => {};
  private onCls: () => void = () => {};
  /** Bytes sent and received, for diagnostics. */
  bytesOut = 0;
  bytesIn = 0;

  constructor(url: string) {
    this.ws = new WebSocket(url);
    this.ws.addEventListener('open', () => {
      for (const m of this.queue.splice(0)) this.ws.send(m);
    });
    this.ws.addEventListener('message', (e) => {
      if (typeof e.data === 'string') {
        this.bytesIn += e.data.length;
        this.onMsg(e.data);
      }
    });
    this.ws.addEventListener('close', () => this.onCls());
    this.ws.addEventListener('error', () => this.onCls());
  }

  send(message: string): void {
    this.bytesOut += message.length;
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(message);
    else if (this.ws.readyState === WebSocket.CONNECTING) this.queue.push(message);
  }
  onMessage(cb: (m: string) => void): void { this.onMsg = cb; }
  onClose(cb: () => void): void { this.onCls = cb; }
  close(): void {
    this.ws.close();
  }
}
