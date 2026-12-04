import { EventEmitter } from "node:events";

/** In-process keyed publication where one listener cannot interrupt another. */
export interface KeyedPubSub<T> {
  subscribe(key: string, listener: (value: T) => void): () => void;
  publish(key: string, value: T): void;
}

/** Create an in-process keyed bus with guarded listeners and publication. */
export function keyedPubSub<T>(label: string, keyName: string): KeyedPubSub<T> {
  const bus = new EventEmitter();
  bus.setMaxListeners(0);

  return {
    subscribe(key, listener) {
      const channel = `${keyName}:${key}`;
      const guarded = (value: T): void => {
        try {
          listener(value);
        } catch (err) {
          console.error(`[${label}] listener threw for ${keyName} ${key}:`, err);
        }
      };
      bus.on(channel, guarded);
      return () => bus.off(channel, guarded);
    },
    publish(key, value) {
      try {
        bus.emit(`${keyName}:${key}`, value);
      } catch (err) {
        console.error(`[${label}] publish failed for ${keyName} ${key}:`, err);
      }
    },
  };
}
