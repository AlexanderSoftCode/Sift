import type { CancelSignal, SignalSource } from "./exit";

export class FakeSignals implements SignalSource {
  readonly listeners = new Map<CancelSignal, Set<() => void>>();
  on(signal: CancelSignal, listener: () => void) {
    if (!this.listeners.has(signal)) this.listeners.set(signal, new Set());
    this.listeners.get(signal)?.add(listener);
  }
  off(signal: CancelSignal, listener: () => void) {
    this.listeners.get(signal)?.delete(listener);
  }
  send(signal: CancelSignal) {
    for (const listener of this.listeners.get(signal) ?? []) listener();
  }
  count(): number {
    return [...this.listeners.values()].reduce((n, set) => n + set.size, 0);
  }
}
