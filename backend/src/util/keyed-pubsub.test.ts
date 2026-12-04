import { expect, spyOn, test } from "bun:test";
import { keyedPubSub } from "./keyed-pubsub";

test("a throwing listener does not interrupt publication or later listeners", () => {
  const bus = keyedPubSub<number>("test-bus", "thing");
  const error = new Error("listener failed");
  const seen: number[] = [];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const offThrowing = bus.subscribe("k1", () => { throw error; });
  const offLater = bus.subscribe("k1", (value) => seen.push(value));
  try {
    expect(() => bus.publish("k1", 42)).not.toThrow();
    expect(seen).toEqual([42]);
    expect(logged).toHaveBeenCalledTimes(1);
    expect(logged).toHaveBeenCalledWith(
      "[test-bus] listener threw for thing k1:",
      error,
    );
  } finally {
    offThrowing();
    offLater();
    logged.mockRestore();
  }
});

test("unsubscribe stops delivery and is harmless when called twice", () => {
  const bus = keyedPubSub<number>("test-bus", "thing");
  const seen: number[] = [];
  const unsubscribe = bus.subscribe("k1", (value) => seen.push(value));

  bus.publish("k1", 1);
  unsubscribe();
  unsubscribe();
  bus.publish("k1", 2);

  expect(seen).toEqual([1]);
});

test("keys are isolated", () => {
  const bus = keyedPubSub<number>("test-bus", "thing");
  const seen: number[] = [];
  const off = bus.subscribe("k1", (value) => seen.push(value));
  try {
    bus.publish("k2", 2);
    bus.publish("k1", 1);
    expect(seen).toEqual([1]);
  } finally {
    off();
  }
});

test("EventEmitter special event names stay isolated", () => {
  const bus = keyedPubSub<number>("test-bus", "thing");
  const seen: number[] = [];
  const logged = spyOn(console, "error").mockImplementation(() => {});
  const offSpecial = bus.subscribe("newListener", (value) => seen.push(value));
  const offOther = bus.subscribe("other", () => {});
  try {
    offOther();
    expect(() => bus.publish("error", 42)).not.toThrow();
    expect({ seen, errorCalls: logged.mock.calls.length }).toEqual({
      seen: [],
      errorCalls: 0,
    });
  } finally {
    offSpecial();
    offOther();
    logged.mockRestore();
  }
});

test("a listener removed during publish receives the current value only", () => {
  const bus = keyedPubSub<number>("test-bus", "thing");
  const seen: string[] = [];
  let offSecond = (): void => {};
  const offFirst = bus.subscribe("k1", () => {
    seen.push("first");
    offSecond();
  });
  offSecond = bus.subscribe("k1", () => seen.push("second"));
  try {
    bus.publish("k1", 1);
    bus.publish("k1", 2);
    expect(seen).toEqual(["first", "second", "first"]);
  } finally {
    offFirst();
    offSecond();
  }
});
