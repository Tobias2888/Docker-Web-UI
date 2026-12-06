import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import fp from 'fastify-plugin';
import { resolveRequestUser } from '../auth/session';
import { resolveRequestEnv } from '../environments/request';
import { LOCAL_ENV_ID } from '../environments/types';

async function contextPlugin(app: FastifyInstance): Promise<void> {
  app.decorateRequest('envId', LOCAL_ENV_ID);
  app.addHook('onRequest', async (req: FastifyRequest) => {
    await resolveRequestEnv(req);
    const resolved = await resolveRequestUser(req);
    if (resolved) {
      req.authUser = resolved.user;
      req.authSessionId = resolved.sessionId;
    }
  });

  app.addHook('onResponse', async (req: FastifyRequest, reply: FastifyReply) => {
    void req;
    void reply;
  });
}

export default fp(contextPlugin, { name: 'context' });
