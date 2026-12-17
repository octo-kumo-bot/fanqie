export type EventListener = (event: string, data: unknown) => void;

/** In-process pub/sub used by the SSE endpoint. */
export class EventHub {
  private listeners = new Set<EventListener>();

  subscribe(listener: EventListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  publish(event: string, data: unknown): void {
    for (const listener of this.listeners) {
      try {
        listener(event, data);
      } catch {
        // A broken client must never affect background work.
      }
    }
  }

  get subscriberCount(): number {
    return this.listeners.size;
  }
}
