import { runScheduledMaintenance } from "./cron";
import { createRouter } from "./router";
import { BackendHealthRegistry } from "./sources/backend-health";
import type { Env, ExecutionContextLike } from "./types";

const health = new BackendHealthRegistry();
const router = createRouter({ health });

export default {
  fetch(request: Request, env: Env, ctx: ExecutionContextLike): Promise<Response> {
    return router.handle(request, env, ctx);
  },
  scheduled(
    _controller: { cron: string; scheduledTime: number },
    env: Env,
    ctx: ExecutionContextLike,
  ): void {
    ctx.waitUntil(runScheduledMaintenance(env, { health }));
  },
};
