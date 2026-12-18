import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { isAppError } from '../errors/app-error';
import { fail } from '../http/envelope';

const DATASTORE_DOWN = new Set([
  'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'EPIPE',
  '57P01', '57P03', '53300', '08006', '08001', '08003', '08004',
]);

/** Router-level failures (bad URL, too-long params) also leave in the standard envelope. */
export function frameworkErrors(err: FastifyError, req: FastifyRequest, reply: FastifyReply): void {
  reply.code(400).send(fail({ code: 'VALIDATION_ERROR', message: err.message }, req.id));
}

/**
 * Central error mapping. Everything leaves as the standard fail() envelope with a stable
 * error code; internal detail stays in logs. Retry-After is attached for 429/503.
 */
export function registerErrorHandler(app: FastifyInstance): void {
  app.setErrorHandler((err, req, reply) => {
    const requestId = req.id;

    if (isAppError(err)) {
      if (err.retryAfter) reply.header('Retry-After', String(err.retryAfter));
      if (err.statusCode >= 500) req.log.error({ err }, 'app error');
      reply.code(err.statusCode).send(fail({ code: err.code, message: err.message, details: err.details }, requestId));
      return;
    }

    if (err instanceof ZodError) {
      reply.code(400).send(
        fail({ code: 'VALIDATION_ERROR', message: 'Request failed validation.', details: { issues: err.issues } }, requestId),
      );
      return;
    }

    // Fastify-native failures (body limit, content-type, JSON parse)
    const status = (err as { statusCode?: number }).statusCode;
    if (status === 413) {
      reply.code(413).send(fail({ code: 'PAYLOAD_TOO_LARGE', message: 'Request body too large.' }, requestId));
      return;
    }
    if (status === 415) {
      reply.code(415).send(fail({ code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Expected application/json.' }, requestId));
      return;
    }
    if (status === 400) {
      reply.code(400).send(fail({ code: 'VALIDATION_ERROR', message: (err as Error).message }, requestId));
      return;
    }

    const code = (err as { code?: string }).code;
    // Constraint races that slipped past explicit checks (e.g. two creates at once).
    if (code === '23505') {
      reply.code(409).send(fail({ code: 'CONFLICT', message: 'The resource already exists.' }, requestId));
      return;
    }
    if (code === '23503') {
      reply.code(409).send(fail({ code: 'CONFLICT', message: 'A referenced resource does not exist.' }, requestId));
      return;
    }
    // A raw datastore connection/timeout error (e.g. Postgres down) is retriable, not a bug.
    if (code && DATASTORE_DOWN.has(code)) {
      req.log.error({ err }, 'datastore unavailable');
      reply.header('Retry-After', '1');
      reply
        .code(503)
        .send(fail({ code: 'SERVICE_UNAVAILABLE', message: 'A backing datastore is temporarily unavailable.' }, requestId));
      return;
    }

    req.log.error({ err }, 'unhandled error');
    reply.code(500).send(fail({ code: 'INTERNAL_ERROR', message: 'Internal error.' }, requestId));
  });

  app.setNotFoundHandler((req, reply) => {
    reply.code(404).send(fail({ code: 'NOT_FOUND', message: 'Route not found.' }, req.id));
  });
}
