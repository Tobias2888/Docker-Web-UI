import fastify from 'fastify';
import { badRequest } from '../src/lib/errors';
async function main() {
  const app = fastify({ logger: false });
  app.get('/x', async () => {
    throw badRequest('boom');
  });
  const r1 = await app.inject({ method: 'GET', url: '/x' });
  console.log('x status', r1.statusCode, 'body', r1.body);
  await app.close();
}
main();