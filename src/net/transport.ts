// Transport abstraction (lead). WebSocket (Phase 2) and the loopback below implement it.

export interface Transport {
  readonly kind: string;
  send(message: string): void;
  onMessage(cb: (message: string) => void): void;
  onClose(cb: () => void): void;
  close(): void;
}
