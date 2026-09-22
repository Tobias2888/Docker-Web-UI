import type { FastifyInstance } from 'fastify';
import fp from 'fastify-plugin';
import { forbidden } from '../lib/errors';

const MUTATING = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

async function csrfPlugin(app: FastifyInstance): Promise<void> {
  app.addHook('onRequest', async (req, reply) => {
    if (!MUTATING.has(req.method)) return;
    const origin = req.headers.origin;
    const host = req.headers.host;
    if (!origin) return;
    try {
      const o = new URL(origin);
      if (o.host !== host) throw forbidden('Cross-origin request rejected');
    } catch (err) {
      if (err instanceof Error && err.message === 'Cross-origin request rejected' && 'status' in err) {
        return reply.code((err as any).status).send((err as any).toBody());
      }
      throw forbidden('Invalid Origin header');
    }
  });

  app.addHook('onSend', async (req, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Cross-Origin-Opener-Policy', 'same-origin');
    reply.header('Permissions-Policy', '');
  });

  void forbidden;
}

export default fp(csrfPlugin, { name: 'csrf' });