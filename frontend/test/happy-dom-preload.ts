// A server-render test can import Radix's layout effect before any DOM exists.
// Bun shares that module cache, so later DOM tests would receive the no-op effect.
import { GlobalRegistrator } from "@happy-dom/global-registrator";

if (typeof window === "undefined") {
  const symbolsBefore = new Set(Object.getOwnPropertySymbols(globalThis));
  GlobalRegistrator.register({ url: "http://localhost:3000/" });
  await import("@radix-ui/react-use-layout-effect");
  await GlobalRegistrator.unregister();
  // unregister() restores string keys only; drop the symbol keys Happy DOM added as well.
  for (const key of Object.getOwnPropertySymbols(globalThis)) {
    if (!symbolsBefore.has(key)) delete (globalThis as Record<symbol, unknown>)[key];
  }
}
