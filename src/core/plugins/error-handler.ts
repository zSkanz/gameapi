import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { ZodError } from 'zod';
import { isAppError } from '../errors/app-error';
import { fail } from '../http/envelope';

const DATASTORE_DOWN = new Set([
  'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'ECONNRESET', 'EPIPE',
  '57P01', '57P03', '53300', '08006', '08001', '08003', '08004',
]);

/**
 * Connection failures that arrive with NO `.code` (pg-pool connect timeouts, ioredis offline
 * queue): the message is the only signal. Matched narrowly, only to turn a 500 into a
 * retriable 503 — anything unrecognised still surfaces as a loud 500.
 */
const OUTAGE_MESSAGES = [
  'Connection terminated',
  'timeout exceeded when trying to connect',
  'Client has encountered a connection error',
  "Stream isn't writeable",
  'Connection is closed.',
];

function looksLikeOutage(err: unknown, code: string | undefined): boolean {
  if (code) return DATASTORE_DOWN.has(code);
  const message = (err as Error)?.message;
  return typeof message === 'string' && OUTAGE_MESSAGES.some((m) => message.includes(m));
}

/** Postgres outcomes that are an answer for the caller, not a crash. Messages stay generic. */
const PG_OUTCOMES: Record<string, { code: string; status: number; message: string; retryAfter?: number }> = {
  '23505': { code: 'CONFLICT', status: 409, message: 'The resource already exists.' },
  '23503': { code: 'CONFLICT', status: 409, message: 'A referenced resource does not exist.' },
  '23514': { code: 'VALIDATION_ERROR', status: 400, message: 'A value is outside its allowed range.' },
  '22P02': { code: 'VALIDATION_ERROR', status: 400, message: 'A value has the wrong type.' },
  '22003': { code: 'VALIDATION_ERROR', status: 400, message: 'A number is outside its allowed range.' },
  '22P05': { code: 'VALIDATION_ERROR', status: 400, message: 'A value contains a character that cannot be stored.' },
  '22021': { code: 'VALIDATION_ERROR', status: 400, message: 'A value contains a character that cannot be stored.' },
  '57014': { code: 'SERVICE_UNAVAILABLE', status: 503, message: 'The query took too long. Try again.', retryAfter: 1 },
  '55P03': { code: 'SERVICE_UNAVAILABLE', status: 503, message: 'Someone else is changing this right now. Try again.', retryAfter: 1 },
};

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
    const pg = code ? PG_OUTCOMES[code] : undefined;
    if (pg) {
      if (pg.retryAfter) reply.header('Retry-After', String(pg.retryAfter));
      if (pg.status >= 500) req.log.error({ err }, 'postgres outcome');
      else req.log.warn({ err }, 'postgres outcome');
      reply.code(pg.status).send(fail({ code: pg.code, message: pg.message }, requestId));
      return;
    }
    // A raw datastore connection/timeout error (e.g. Postgres down) is retriable, not a bug.
    if (looksLikeOutage(err, code)) {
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
