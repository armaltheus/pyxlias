import { createRouter } from "./router";
import type { Env, ExecutionContextLike } from "./types";

const router = createRouter();

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    return router.handle(request, env, ctx);
  },
};
