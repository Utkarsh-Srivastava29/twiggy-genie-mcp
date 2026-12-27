import { EventEmitter } from "node:events";

/** In-process pub/sub used to push cart and order updates to SSE listeners. */
export type UserEvent =
  | { type: "cart"; cart: unknown }
  | { type: "order"; order: unknown };

const bus = new EventEmitter();
bus.setMaxListeners(0);

export function publish(userId: string, event: UserEvent): void {
  bus.emit(`user:${userId}`, event);
}

export function subscribe(userId: string, fn: (e: UserEvent) => void): () => void {
  const key = `user:${userId}`;
  bus.on(key, fn);
  return () => bus.off(key, fn);
}
