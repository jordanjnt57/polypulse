import { PolyPulseEngine } from './engine';
import type { Env } from './types';

export { PolyPulseEngine };

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/') || url.pathname === '/ws') {
      const id = env.POLYPULSE_ENGINE.idFromName('global');
      const stub = env.POLYPULSE_ENGINE.get(id);
      return stub.fetch(request);
    }
    return env.ASSETS.fetch(request);
  },

  async scheduled(_controller: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    const id = env.POLYPULSE_ENGINE.idFromName('global');
    const stub = env.POLYPULSE_ENGINE.get(id);
    ctx.waitUntil(stub.fetch('https://internal/_internal/tick', { method: 'POST' }));
  },
} satisfies ExportedHandler<Env>;
