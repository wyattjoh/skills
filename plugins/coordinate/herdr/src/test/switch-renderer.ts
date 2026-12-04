// herdr-dev's shared renderer mocks gpui-base without Switch, which herdr-ui's switchControl
// builds on. This preload runs first and wraps `mock.module`, so the renderer's gpui-base mock
// gains a Switch recorded like any flex element: the policy dialog's switches render as nodes the
// tests read by id and press through `on_change`.
import { mock } from "bun:test";

type Factories = { h_flex: () => { id: (value: string) => unknown } };

const register = mock.module.bind(mock);

const withSwitch = (base: Factories) => ({
  ...base,
  Switch: { new: (id: string): unknown => base.h_flex().id(id) },
});

mock.module = ((specifier: string, factory: () => unknown) =>
  register(
    specifier,
    specifier === "gpui-base" ? () => withSwitch(factory() as Factories) : factory,
  )) as typeof mock.module;
