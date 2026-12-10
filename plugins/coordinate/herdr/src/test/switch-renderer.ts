// herdr-dev's shared renderer mocks gpui-base without Switch, which herdr-ui's switchControl
// builds on. This preload runs first and wraps `mock.module`, so the renderer's gpui-base mock
// gains a HoverCard and a Switch recorded like any flex element: the policy dialog's switches render as nodes the
// tests read by id and press through `on_change`.
import { mock } from "bun:test";

type Factories = {
  h_flex: () => { id: (value: string) => unknown };
  Popover: { new: (id: string) => unknown };
};

const register = mock.module.bind(mock);

const withSwitch = (base: Factories) => ({
  ...base,
  Switch: { new: (id: string): unknown => base.h_flex().id(id) },
  HoverCard: { new: (id: string): unknown => hoverCard(base.h_flex().id(id)) },
});

type Chain = Record<string | symbol, unknown>;

// The reference chips' HoverCard: its trigger is the one child, as the pane draws it at rest, and
// its card is kept on the node as the `hover_content` style so a test reads it without it
// leaking into the surrounding row's text.
const hoverCard = (inner: unknown): unknown => {
  const node = inner as Chain;
  const wrapped: unknown = new Proxy(node, {
    get: (_target, key) => {
      const value = node[key];
      if (typeof value !== "function") return value;
      const method = value as (...args: unknown[]) => unknown;
      if (key === "content")
        return (card: unknown) => {
          (node.hover_content as (card: unknown) => unknown)(card);
          return wrapped;
        };
      return (...args: unknown[]) => {
        const result = method(...args);
        return result === inner ? wrapped : result;
      };
    },
  });
  return wrapped;
};

mock.module = ((specifier: string, factory: () => unknown) =>
  register(
    specifier,
    specifier === "gpui-base" ? () => withSwitch(factory() as Factories) : factory,
  )) as typeof mock.module;
