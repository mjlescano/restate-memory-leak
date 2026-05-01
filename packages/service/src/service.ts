import * as restateUnpatched from "@restatedev/restate-sdk/fetch";
import * as restatePatched from "@restatedev/restate-sdk-patched/fetch";

export const leakyObject = restateUnpatched.object({
  name: "test-leaky",
  handlers: {
    ping: async (_ctx: restateUnpatched.ObjectContext) => "pong",
  },
});

export const fixedObject = restatePatched.object({
  name: "test-fixed",
  handlers: {
    ping: async (_ctx: restatePatched.ObjectContext) => "pong",
  },
});
