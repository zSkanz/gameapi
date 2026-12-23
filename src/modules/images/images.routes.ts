import { zstdDecompressSync } from 'node:zlib';
import type { FastifyInstance } from 'fastify';
import { ok } from '../../core/http/envelope';
import { parseBody, parseInput } from '../../core/http/validation';
import { requireGame } from '../../core/http/guards';
import { actorId } from '../../core/auth/principal';
import type { ImagesRepository } from './images.repository';
import { decodeBase64, fetchSource, processImage } from './images.process';
import * as S from './images.schemas';

const P = { gameId: 'Game identifier (path).', code: `Image code: ${S.CODE_LENGTH} characters, case-insensitive (path).` };
const INFO = {
  code: 'K7M2Q', status: 'approved', width: 256, height: 192, bytes: 41230, uploaderId: 'discord:240561290012', label: 'Bandeira do clã',
  source: 'url', loads: 12, lastLoadAt: '2026-12-18T12:05:00.000Z', reviewedBy: null, reviewedAt: null, createdAt: '2026-12-18T12:00:00.000Z',
  expiresAt: '2026-12-18T13:00:00.000Z',
};
const SETTINGS = { requireApproval: false, maxSize: 256, maxImages: 10000, perUploaderPerDay: 20, ttlSeconds: 3600, keepLatest: true };

/** Mounted by app.ts under /v1/games/:gameId/images (and by the panel under /v1/panel/games/:gameId/images). */
export function registerImagesRoutes(app: FastifyInstance, repo: ImagesRepository): void {
  app.post(
    '/',
    {
      bodyLimit: S.UPLOAD_BODY_LIMIT,
      preHandler: [requireGame('images:write', { autoProvision: () => true })],
      config: {
        docs: {
          group: 'Images',
          summary:
            `Turn a picture into a ${S.CODE_LENGTH}-character code. Send a public https url (a Discord attachment, for example) OR the file as base64 in data. ` +
            'The picture is shrunk to fit the game\'s max size (256 by default, at most 1024), stored as RGBA pixels and given a code. ' +
            'Sending the same picture again returns the same code (duplicate: true). When the game requires approval, the code works in game only after someone approves it in the panel. ' +
            'Codes expire after the game\'s ttlSeconds (1 hour by default; expiresAt says when) and are then deleted with their pixels. ' +
            'With keepLatest (default), a new picture from the same uploaderId deletes their previous codes (listed in replaced).',
          params: { gameId: P.gameId },
          body: S.CreateBody,
          requestExample: { url: 'https://cdn.discordapp.com/attachments/123/456/flag.png', uploaderId: 'discord:240561290012', label: 'Bandeira do clã' },
          responseExample: { ...INFO, loads: 0, lastLoadAt: null, duplicate: false, replaced: ['H4XQ9'] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const b = parseBody(S.CreateBody, req.body);
      const settings = await repo.getSettings(gameId);
      await repo.assertQuota(gameId, settings, b.uploaderId);
      const source = b.url !== undefined ? await fetchSource(b.url) : decodeBase64(b.data!);
      const img = await processImage(source, Math.min(settings.maxSize, b.maxSize ?? S.MAX_EDGE));
      return ok(
        await repo.create(gameId, img, {
          status: settings.requireApproval ? 'pending' : 'approved',
          uploaderId: b.uploaderId,
          label: b.label || undefined,
          source: b.url !== undefined ? 'url' : 'upload',
          ttlSeconds: settings.ttlSeconds,
          keepLatest: settings.keepLatest,
        }),
        req.id,
      );
    },
  );

  app.get(
    '/settings',
    {
      preHandler: [requireGame('images:read')],
      config: {
        docs: {
          group: 'Images',
          summary:
            'The game\'s image rules: approval queue, max size, how many images it may store, how many one uploader may send per day, ' +
            'how long a code works (ttlSeconds, 0 = forever) and whether a new picture replaces the uploader\'s previous one (keepLatest).',
          params: { gameId: P.gameId },
          responseExample: SETTINGS,
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok(await repo.getSettings(gameId), req.id);
    },
  );

  app.put(
    '/settings',
    {
      preHandler: [requireGame('images:write')],
      config: {
        docs: {
          group: 'Images',
          summary: 'Change the image rules. Only the fields sent change. perUploaderPerDay: 0 means no daily limit. ttlSeconds: 0 means codes never expire (applies to new codes). Existing images keep their size.',
          params: { gameId: P.gameId },
          body: S.SettingsBody,
          requestExample: { requireApproval: true, maxSize: 512, ttlSeconds: 7200 },
          responseExample: { ...SETTINGS, requireApproval: true, maxSize: 512, ttlSeconds: 7200 },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      return ok(await repo.putSettings(gameId, parseBody(S.SettingsBody, req.body)), req.id);
    },
  );

  app.get(
    '/',
    {
      preHandler: [requireGame('images:read')],
      config: {
        docs: {
          group: 'Images',
          summary: 'List images, newest first. Query: ?status=pending|approved|rejected&uploaderId=...&limit=50&offset=0. pending counts the approval queue.',
          params: { gameId: P.gameId },
          responseExample: { total: 1, pending: 0, limit: 50, offset: 0, items: [INFO] },
        },
      },
    },
    async (req) => {
      const { gameId } = parseInput(S.GameParams, req.params);
      const q = parseInput(S.ListQuery, req.query);
      const { items, total, pending } = await repo.list(gameId, q);
      return ok({ total, pending, limit: q.limit, offset: q.offset, items }, req.id);
    },
  );

  app.get(
    '/:code',
    {
      preHandler: [requireGame('images:read')],
      config: {
        docs: {
          group: 'Images',
          summary:
            'Load an approved image to draw it in game. data is base64 of the RGBA8 pixels (4 bytes per pixel, rows top to bottom), zstd-compressed by default: ' +
            'in Luau, EncodingService:DecompressBuffer(EncodingService:Base64Decode(buffer.fromstring(data)), Enum.CompressionAlgorithm.Zstd) gives the buffer for ' +
            'EditableImage:WritePixelsBuffer. ?compression=none skips the compression. A pending or rejected code answers IMAGE_PENDING / IMAGE_REJECTED (403).',
          params: P,
          responseExample: { code: 'K7M2Q', width: 256, height: 192, format: 'rgba8', compression: 'zstd', data: 'KLUv/WAAAA...' },
        },
      },
    },
    async (req) => {
      const { gameId, code } = parseInput(S.CodeParams, req.params);
      const { compression } = parseInput(S.LoadQuery, req.query);
      const img = await repo.load(gameId, code);
      const data = compression === 'zstd' ? img.data : zstdDecompressSync(Buffer.from(img.data, 'base64')).toString('base64');
      return ok({ code, width: img.width, height: img.height, format: 'rgba8', compression, data }, req.id);
    },
  );

  app.get(
    '/:code/info',
    {
      preHandler: [requireGame('images:read')],
      config: { docs: { group: 'Images', summary: 'An image\'s details (status, size, uploader, loads) without the pixels. Works for any status.', params: P, responseExample: INFO } },
    },
    async (req) => {
      const { gameId, code } = parseInput(S.CodeParams, req.params);
      return ok(await repo.get(gameId, code), req.id);
    },
  );

  app.get(
    '/:code/preview.png',
    {
      preHandler: [requireGame('images:read')],
      config: { docs: { group: 'Images', summary: 'The stored picture as a PNG (any status), for the panel and for a Discord bot to show back.', params: P } },
    },
    async (req, reply) => {
      const { gameId, code } = parseInput(S.CodeParams, req.params);
      const png = await repo.preview(gameId, code);
      reply.type('image/png').header('cache-control', 'private, max-age=300').header('x-content-type-options', 'nosniff');
      return png;
    },
  );

  app.patch(
    '/:code',
    {
      preHandler: [requireGame('images:write')],
      config: {
        docs: {
          group: 'Images',
          summary: 'Approve or reject an image (status), or rename it (label). Approving makes the code work in game right away and restarts its expiry clock.',
          params: P,
          body: S.UpdateBody,
          requestExample: { status: 'approved' },
          responseExample: { ...INFO, reviewedBy: 'user:7d1c...', reviewedAt: '2026-12-18T12:10:00.000Z' },
        },
      },
    },
    async (req) => {
      const { gameId, code } = parseInput(S.CodeParams, req.params);
      const body = parseBody(S.UpdateBody, req.body);
      const ttl = body.status === 'approved' ? (await repo.getSettings(gameId)).ttlSeconds : 0;
      return ok(await repo.update(gameId, code, body, actorId(req.principal!), ttl), req.id);
    },
  );

  app.delete(
    '/:code',
    {
      preHandler: [requireGame('images:write')],
      config: { docs: { group: 'Images', summary: 'Delete an image. Its code stops working at once and may be handed out again later.', params: P, responseExample: { deleted: true } } },
    },
    async (req) => {
      const { gameId, code } = parseInput(S.CodeParams, req.params);
      await repo.remove(gameId, code);
      return ok({ deleted: true }, req.id);
    },
  );
}
