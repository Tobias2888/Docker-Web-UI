import fs from 'node:fs/promises';
import path from 'node:path';
import fastify, { type FastifyError, type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import helmet from '@fastify/helmet';
import cookie from '@fastify/cookie';
import rateLimit from '@fastify/rate-limit';
import fastifyStatic from '@fastify/static';
import websocket from '@fastify/websocket';
import { AppError, describeIssues, tooMany } from './lib/errors';
import { pingDb } from './db/pool';
import { config } from './config';
import { redactUrl } from './lib/redact';
import { rewriteEnvUrl } from './environments/request';
import contextPlugin from './plugins/context';
import csrfPlugin from './plugins/csrf';
import authRoutes from './routes/auth';
import signInSecurityRoutes from './routes/signInSecurity';
import dockerRoutes from './routes/docker';
import volumeFileRoutes from './routes/volumeFiles';
import selfUpdateRoutes from './routes/selfUpdate';
import { appVersion } from './version';
import updateRoutes from './routes/updates';
import bandwidthRoutes from './routes/bandwidth';
import environmentRoutes from './routes/environments';
import stackRoutes from './routes/stacks';
import backupRoutes from './routes/backups';
import appBackupRoutes from './routes/appBackups';
import backupTargetRoutes from './routes/backupTargets';
import backupManagerRoutes from './routes/backupManager';
import externalStackRoutes from './routes/externalStacks';
import registryRoutes from './routes/registries';
import webhookRoutes from './routes/webhooks';
import webhookHandlers from './routes/webhookHandlers';
import adminRoutes from './routes/admin';
import mcpTokenRoutes from './routes/mcpTokens';
import stackImportRoutes from './routes/stackImport';
import v1Routes from './routes/v1';
import mcpRoutes from './mcp/server';
import wsRoutes from './streaming/routes';

export async function findFrontendDist(): Promise<string | null> {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'frontend', 'dist'),
    path.resolve(__dirname, '..', '..', '..', 'frontend', 'dist'),
    path.resolve(process.cwd(), 'frontend', 'dist'),
    path.resolve(process.cwd(), 'dist-frontend')
  ];
  for (const c of candidates) {
    try {
      const st = await fs.stat(c);
      if (st.isDirectory()) {
        try {
          await fs.access(path.join(c, 'index.html'));
          return c;
        } catch {
          continue;
        }
      }
    } catch {
      // candidate directory not readable: try the next one
    }
  }
  return null;
}

export async function buildApp(): Promise<FastifyInstance> {
  const app = fastify({
    logger: {
      level: config.nodeEnv === 'production' ? 'info' : 'debug',
      redact: {
        paths: ['req.headers.authorization', 'req.headers.cookie', 'req.headers["x-stack-token"]'],
        censor: '[REDACTED]'
      },
      serializers: {
        // Like Fastify's default, but webhook tokens passed as ?token= must not end up in the logs.
        req: (req) => ({
          method: req.method,
          url: redactUrl(req.url),
          host: req.host,
          remoteAddress: req.ip,
          remotePort: req.socket?.remotePort
        })
      }
    },
    trustProxy: config.trustProxy > 0 ? String(config.trustProxy) : false,
    rewriteUrl: rewriteEnvUrl,
    bodyLimit: 2 * 1024 * 1024
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        imgSrc: ["'self'", 'data:'],
        fontSrc: ["'self'", 'data:'],
        connectSrc: ["'self'", 'ws:', 'wss:'],
        workerSrc: ["'self'", 'blob:'],
        frameAncestors: ["'none'"],
        formAction: ["'self'"],
        // Helmet adds this by default. It makes browsers fetch every script and stylesheet over https://,
        // so the UI stays blank when served over plain HTTP on anything but localhost. All resources are
        // same-origin, so behind an HTTPS proxy it adds nothing.
        upgradeInsecureRequests: null
      }
    },
    crossOriginResourcePolicy: { policy: 'same-site' }
  });

  await app.register(cookie);
  await app.register(rateLimit, {
    global: true,
    max: config.rateLimitPerMinute,
    timeWindow: 60_000,
    // Thrown, so it must be an AppError: a plain object reached the error handler as a 500.
    errorResponseBuilder: (_req, ctx) => tooMany(`Too many requests; try again in ${ctx.after}`)
  });
  await app.register(websocket, {
    options: { maxPayload: 1024 * 1024 }
  });

  const dist = await findFrontendDist();
  if (dist) {
    await app.register(fastifyStatic, { root: dist, wildcard: false, index: ['index.html'] });
  }

  // Must be set before any plugin/route is registered: Fastify plugins keep the error handler
  // that was in place when they were registered.
  app.setErrorHandler((err: FastifyError | Error, req, reply) => {
    if (err instanceof AppError) {
      return reply.code(err.status).send(err.toBody());
    }
    if (err instanceof ZodError) {
      return reply
        .code(422)
        .send({ error: { code: 'VALIDATION', message: `Invalid request parameters: ${describeIssues(err)}` } });
    }
    if ('validation' in err && err.validation) {
      return reply.code(400).send({ error: { code: 'VALIDATION', message: 'Request validation failed' } });
    }
    if ('statusCode' in err && err.statusCode && err.statusCode < 500) {
      return reply.code(err.statusCode).send({ error: { code: 'BAD_REQUEST', message: err.message } });
    }
    req.log.error({ err }, 'unhandled error');
    const message = config.nodeEnv === 'production' ? 'Internal server error' : err.message;
    return reply.code(500).send({ error: { code: 'INTERNAL', message } });
  });

  await app.register(contextPlugin);
  await app.register(csrfPlugin);

  app.get('/healthz', async (req, reply) => {
    try {
      await pingDb();
      return { status: 'ok', db: 'up', version: appVersion };
    } catch {
      return reply.code(503).send({ status: 'degraded', db: 'down' });
    }
  });

  await app.register(authRoutes);
  await app.register(signInSecurityRoutes);
  await app.register(environmentRoutes);
  await app.register(dockerRoutes);
  await app.register(volumeFileRoutes);
  await app.register(updateRoutes);
  await app.register(selfUpdateRoutes);
  await app.register(bandwidthRoutes);
  await app.register(stackRoutes);
  await app.register(backupRoutes);
  await app.register(appBackupRoutes);
  await app.register(backupTargetRoutes);
  await app.register(backupManagerRoutes);
  await app.register(externalStackRoutes);
  await app.register(registryRoutes);
  await app.register(webhookRoutes);
  await app.register(webhookHandlers);
  await app.register(adminRoutes);
  await app.register(mcpTokenRoutes);
  await app.register(stackImportRoutes);
  await app.register(v1Routes);
  await app.register(mcpRoutes);
  await app.register(wsRoutes);

  if (dist) {
    app.setNotFoundHandler((req, reply) => {
      if (req.raw.url?.startsWith('/api')) {
        return reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Not found' } });
      }
      return reply.sendFile('index.html');
    });
  }

  return app;
}
