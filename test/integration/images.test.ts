import { zstdDecompressSync } from 'node:zlib';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import sharp from 'sharp';
import { call, DB_URL, ROOT_KEY, setup } from './helpers';

/** A w x h PNG filled with one colour, as base64. */
async function png(w: number, h: number, rgb: [number, number, number], alpha = 1): Promise<string> {
  const buf = await sharp({ create: { width: w, height: h, channels: 4, background: { r: rgb[0], g: rgb[1], b: rgb[2], alpha } } }).png().toBuffer();
  return buf.toString('base64');
}

describe.skipIf(!DB_URL)('images (real Postgres + Redis)', () => {
  let app: FastifyInstance;
  const I = '/v1/games/gi/images';
  const t = { token: ROOT_KEY };
  beforeAll(async () => {
    app = await setup();
  });
  afterAll(async () => {
    await app?.close();
  });

  it('turns an upload into a code, shrinks it and loads the exact pixels back', async () => {
    const a = await call(app, 'POST', I, { ...t, body: { data: await png(800, 400, [255, 0, 0]), uploaderId: 'discord:1', label: 'Red' } });
    expect(a.status).toBe(200);
    expect(a.body.data).toMatchObject({ status: 'approved', width: 256, height: 128, uploaderId: 'discord:1', label: 'Red', source: 'upload', duplicate: false });
    const code: string = a.body.data.code;
    expect(code).toMatch(/^[23456789ABCDEFGHJKMNPQRSTUVWXYZ]{5}$/);

    // lower case and spaces are accepted, as players type them
    const l = await call(app, 'GET', `${I}/${code.toLowerCase()}`, t);
    expect(l.body.data).toMatchObject({ code, width: 256, height: 128, format: 'rgba8', compression: 'zstd' });
    const pixels = zstdDecompressSync(Buffer.from(l.body.data.data, 'base64'));
    expect(pixels.length).toBe(256 * 128 * 4);
    expect([...pixels.subarray(0, 4)]).toEqual([255, 0, 0, 255]);

    const raw = await call(app, 'GET', `${I}/${code}?compression=none`, t);
    expect(Buffer.from(raw.body.data.data, 'base64').equals(pixels)).toBe(true);

    const info = await call(app, 'GET', `${I}/${code}/info`, t);
    expect(info.body.data.loads).toBe(2);

    const prev = await app.inject({ method: 'GET', url: `${I}/${code}/preview.png`, headers: { authorization: `Bearer ${ROOT_KEY}` } });
    expect(prev.statusCode).toBe(200);
    expect(prev.headers['content-type']).toBe('image/png');
    expect((await sharp(prev.rawPayload).metadata()).width).toBe(256);
  });

  it('returns the same code for the same picture and never enlarges', async () => {
    const data = await png(40, 30, [0, 128, 255]);
    const a = await call(app, 'POST', I, { ...t, body: { data } });
    const b = await call(app, 'POST', I, { ...t, body: { data: `data:image/png;base64,${data}` } });
    expect(a.body.data).toMatchObject({ width: 40, height: 30, duplicate: false });
    expect(b.body.data).toMatchObject({ code: a.body.data.code, duplicate: true });
  });

  it('holds codes for approval when the game asks for it', async () => {
    const s = await call(app, 'PUT', `${I}/settings`, { ...t, body: { requireApproval: true, maxSize: 64 } });
    expect(s.body.data).toMatchObject({ requireApproval: true, maxSize: 64, perUploaderPerDay: 20 });
    const a = await call(app, 'POST', I, { ...t, body: { data: await png(100, 100, [0, 255, 0]) } });
    expect(a.body.data).toMatchObject({ status: 'pending', width: 64, height: 64 });
    const code = a.body.data.code;
    expect((await call(app, 'GET', `${I}/${code}`, t)).body.error.code).toBe('IMAGE_PENDING');
    const list = await call(app, 'GET', `${I}?status=pending`, t);
    expect(list.body.data.pending).toBe(1);
    expect(list.body.data.items.map((i: any) => i.code)).toEqual([code]);

    const ok = await call(app, 'PATCH', `${I}/${code}`, { ...t, body: { status: 'approved' } });
    expect(ok.body.data).toMatchObject({ status: 'approved' });
    expect(ok.body.data.reviewedAt).toBeTruthy();
    expect((await call(app, 'GET', `${I}/${code}`, t)).status).toBe(200);

    await call(app, 'PATCH', `${I}/${code}`, { ...t, body: { status: 'rejected' } });
    expect((await call(app, 'GET', `${I}/${code}`, t)).body.error.code).toBe('IMAGE_REJECTED');

    expect((await call(app, 'DELETE', `${I}/${code}`, t)).body.data).toEqual({ deleted: true });
    expect((await call(app, 'GET', `${I}/${code}`, t)).body.error.code).toBe('IMAGE_NOT_FOUND');
    await call(app, 'PUT', `${I}/settings`, { ...t, body: { requireApproval: false } });
  });

  it('limits uploads per uploader per day', async () => {
    await call(app, 'PUT', `${I}/settings`, { ...t, body: { perUploaderPerDay: 2 } });
    const up = async (c: number) => call(app, 'POST', I, { ...t, body: { data: await png(8, 8, [c, c, c]), uploaderId: 'discord:spam' } });
    expect((await up(1)).status).toBe(200);
    expect((await up(2)).status).toBe(200);
    expect((await up(3)).body.error.code).toBe('IMAGE_UPLOADER_LIMIT');
    await call(app, 'PUT', `${I}/settings`, { ...t, body: { perUploaderPerDay: 20 } });
  });

  it('codes expire after the game ttl, and a new picture replaces the uploader\'s previous one', async () => {
    const s = await call(app, 'GET', `${I}/settings`, t);
    expect(s.body.data).toMatchObject({ ttlSeconds: 3600, keepLatest: true });
    const up = async (c: number, who = 'discord:keeper') => call(app, 'POST', I, { ...t, body: { data: await png(9, 9, [c, 10, 10]), uploaderId: who } });

    const a = await up(50);
    const left = Date.parse(a.body.data.expiresAt) - Date.now();
    expect(left).toBeGreaterThan(3590_000);
    expect(left).toBeLessThanOrEqual(3600_000);
    expect(a.body.data.replaced).toEqual([]);
    const b = await up(60);
    expect(b.body.data.replaced).toEqual([a.body.data.code]);
    expect((await call(app, 'GET', `${I}/${a.body.data.code}`, t)).body.error.code).toBe('IMAGE_NOT_FOUND');
    expect((await up(70, 'discord:other')).body.data.replaced).toEqual([]); // someone else's stays
    expect((await call(app, 'GET', `${I}/${b.body.data.code}`, t)).status).toBe(200);

    // past its expiry: refused at once, purged later with its pixels
    await app.pg.query(`UPDATE image_code SET expires_at = now() - interval '1 second' WHERE game_id = 'gi' AND code = $1`, [b.body.data.code]);
    const gone = await call(app, 'GET', `${I}/${b.body.data.code}`, t);
    expect(gone.status).toBe(410);
    expect(gone.body.error.code).toBe('IMAGE_EXPIRED');
    // the same picture again gets a fresh code instead of the dead one
    const again = await up(60, 'discord:third');
    expect(again.body.data.duplicate).toBe(false);
    expect(again.body.data.code).not.toBe(b.body.data.code);
    await app.pg.query(`UPDATE image_code SET expires_at = now() - interval '1 second' WHERE game_id = 'gi' AND code = $1`, [again.body.data.code]);
    const { ImagesRepository } = await import('../../src/modules/images/images.repository');
    expect(await new ImagesRepository(app.pg).purgeExpired()).toBe(1);
    expect((await call(app, 'GET', `${I}/${again.body.data.code}/info`, t)).status).toBe(404);

    // 0 = never expires; keepLatest off keeps every picture
    await call(app, 'PUT', `${I}/settings`, { ...t, body: { ttlSeconds: 0, keepLatest: false } });
    const c = await up(80);
    const d = await up(90);
    expect(c.body.data.expiresAt).toBeNull();
    expect(d.body.data.replaced).toEqual([]);
    await call(app, 'PUT', `${I}/settings`, { ...t, body: { ttlSeconds: 3600, keepLatest: true } });
  });

  it('refuses junk, bad codes and private URLs', async () => {
    expect((await call(app, 'POST', I, { ...t, body: { data: Buffer.from('not an image').toString('base64') } })).body.error.code).toBe('IMAGE_UNREADABLE');
    const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>').toString('base64');
    expect((await call(app, 'POST', I, { ...t, body: { data: svg } })).body.error.code).toBe('IMAGE_UNREADABLE');
    expect((await call(app, 'POST', I, { ...t, body: {} })).status).toBe(400);
    expect((await call(app, 'POST', I, { ...t, body: { url: 'https://127.0.0.1/a.png' } })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await call(app, 'POST', I, { ...t, body: { url: 'http://example.com/a.png' } })).body.error.code).toBe('VALIDATION_ERROR');
    expect((await call(app, 'GET', `${I}/O0I1L`, t)).body.error.code).toBe('VALIDATION_ERROR');
  });
});
