import { useState, type ChangeEvent } from 'react';
import { useOutletContext } from 'react-router-dom';
import { Check, Settings2, Trash2, Upload, X } from 'lucide-react';
import { api, imagePreviewUrl, type ImageInfo, type ImageSettings, type ImageStatus } from '../api';
import { useAsync } from '../useAsync';
import {
  Alert, ConfirmModal, CopyButton, EmptyState, ErrorState, FormDialog, LoadingState, Modal, Pager, TimeCell, num, relTime, useSubmit, useToast,
} from '../ui';
import type { GameContext } from './GameDetail';

const LIMIT = 48;
type Filter = 'all' | ImageStatus;

const STATUS_BADGE: Record<ImageStatus, string> = { approved: 'badge badge-ok', pending: 'badge badge-warn', rejected: 'badge badge-danger' };
const STATUS_LABEL: Record<ImageStatus, string> = { approved: 'Approved', pending: 'Waiting', rejected: 'Rejected' };

/**
 * Image codes: a picture sent by a player (through a game server or any tool with an API key) becomes a short code
 * the game loads into an EditableImage. With approval on, codes work only after a review here.
 */
export function ImagesTab() {
  const { gameId, can } = useOutletContext<GameContext>();
  const [filter, setFilter] = useState<Filter>('all');
  const [offset, setOffset] = useState(0);
  const [open, setOpen] = useState<ImageInfo | null>(null);
  const [uploading, setUploading] = useState(false);
  const [editingRules, setEditingRules] = useState(false);
  const settings = useAsync((signal) => api.imageSettings(gameId, signal), [gameId]);
  const list = useAsync(
    (signal) => api.listImages(gameId, { ...(filter === 'all' ? {} : { status: filter }), limit: LIMIT, offset }, signal),
    [gameId, filter, offset],
  );
  const reload = () => {
    list.reload();
    setOpen(null);
  };
  const pending = list.data?.pending ?? 0;

  return (
    <div className="stack">
      <div className="row row-wrap">
        <div className="seg" role="group" aria-label="Filter">
          {(['all', 'pending', 'approved', 'rejected'] as const).map((f) => (
            <button key={f} type="button" className="seg-btn" aria-pressed={filter === f} onClick={() => { setFilter(f); setOffset(0); }}>
              {f === 'all' ? 'All' : f === 'pending' ? `Waiting${pending ? ` (${pending})` : ''}` : STATUS_LABEL[f]}
            </button>
          ))}
        </div>
        <div className="spacer" />
        {can.imagesWrite ? (
          <>
            <button className="btn" onClick={() => setEditingRules(true)} disabled={!settings.data}>
              <Settings2 size={14} />
              Rules
            </button>
            <button className="btn btn-primary" onClick={() => setUploading(true)}>
              <Upload size={14} />
              Upload image
            </button>
          </>
        ) : null}
      </div>

      {settings.data ? (
        <p className="hint" style={{ margin: 0 }}>
          Images are shrunk to fit {settings.data.maxSize}×{settings.data.maxSize}.{' '}
          {settings.data.requireApproval ? 'New codes wait for approval before they work in game.' : 'New codes work in game right away.'}{' '}
          {settings.data.perUploaderPerDay > 0 ? `Each uploader may send ${settings.data.perUploaderPerDay} per day.` : 'No daily limit per uploader.'}{' '}
          {settings.data.ttlSeconds > 0 ? `Codes expire ${duration(settings.data.ttlSeconds)} after they are created or approved.` : 'Codes never expire.'}{' '}
          {settings.data.keepLatest ? 'A new picture replaces the uploader\'s previous one.' : ''}
        </p>
      ) : null}
      {pending > 0 && filter !== 'pending' ? (
        <Alert kind="warn">
          {pending} image{pending === 1 ? ' is' : 's are'} waiting for approval.{' '}
          <button type="button" className="btn-link" onClick={() => { setFilter('pending'); setOffset(0); }}>Review now</button>
        </Alert>
      ) : null}

      <div className="card">
        {list.loading ? (
          <LoadingState label="Loading images…" />
        ) : list.error ? (
          <ErrorState error={list.error} retry={list.reload} />
        ) : !list.data || list.data.items.length === 0 ? (
          <EmptyState
            title={filter === 'pending' ? 'Nothing to review' : 'No images yet'}
            msg="A picture becomes a 5-character code when a game server (or any tool with an API key) sends it to POST /images. Players type the code in game to show it."
          />
        ) : (
          <>
            <div className="image-grid">
              {list.data.items.map((i) => (
                <button key={i.code} type="button" className="image-tile" onClick={() => setOpen(i)}>
                  <div className="image-thumb">
                    <img src={imagePreviewUrl(gameId, i.code)} alt={i.label ?? i.code} loading="lazy" />
                  </div>
                  <div className="image-meta">
                    <span className="mono cell-strong">{i.code}</span>
                    <span className={STATUS_BADGE[i.status]}>{STATUS_LABEL[i.status]}</span>
                  </div>
                  <div className="image-sub">
                    {i.label ?? `${i.width}×${i.height}`} · {relTime(i.createdAt)}
                    {i.expiresAt ? ` · expires ${relTime(i.expiresAt)}` : ''}
                  </div>
                </button>
              ))}
            </div>
            <Pager total={list.data.total} limit={LIMIT} offset={offset} onOffset={setOffset} />
          </>
        )}
      </div>

      {open ? <ImageDialog gameId={gameId} image={open} canWrite={can.imagesWrite} onClose={() => setOpen(null)} onDone={reload} /> : null}
      {uploading ? <UploadDialog gameId={gameId} onClose={() => setUploading(false)} onDone={() => { setUploading(false); reload(); }} /> : null}
      {editingRules && settings.data ? (
        <RulesDialog gameId={gameId} current={settings.data} onClose={() => setEditingRules(false)} onDone={() => { setEditingRules(false); settings.reload(); }} />
      ) : null}
    </div>
  );
}

function ImageDialog({ gameId, image, canWrite, onClose, onDone }: { gameId: string; image: ImageInfo; canWrite: boolean; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const setStatus = async (status: ImageStatus) => {
    setBusy(true);
    try {
      await api.updateImage(gameId, image.code, { status });
      toast.success(status === 'approved' ? `${image.code} approved. It works in game now.` : status === 'rejected' ? `${image.code} rejected.` : `${image.code} is waiting again.`);
      onDone();
    } catch (err) {
      toast.error(err);
    } finally {
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      await api.deleteImage(gameId, image.code);
      toast.success(`${image.code} deleted.`);
      onDone();
    } catch (err) {
      toast.error(err);
      setBusy(false);
    }
  };

  if (deleting) {
    return (
      <ConfirmModal title={`Delete image ${image.code}?`} busy={busy} onConfirm={remove} onClose={() => setDeleting(false)}>
        The code stops working in game at once. Players who saved it will see nothing.
      </ConfirmModal>
    );
  }
  return (
    <Modal
      title={`Image ${image.code}`}
      wide
      onClose={onClose}
      footer={
        canWrite ? (
          <>
            <button className="btn btn-danger" onClick={() => setDeleting(true)} disabled={busy}>
              <Trash2 size={14} />
              Delete
            </button>
            <div className="spacer" />
            {image.status !== 'rejected' ? (
              <button className="btn" onClick={() => setStatus('rejected')} disabled={busy}>
                <X size={14} />
                Reject
              </button>
            ) : null}
            {image.status !== 'approved' ? (
              <button className="btn btn-primary" onClick={() => setStatus('approved')} disabled={busy}>
                <Check size={14} />
                Approve
              </button>
            ) : null}
          </>
        ) : undefined
      }
    >
      <div className="image-detail">
        <div className="image-big">
          <img src={imagePreviewUrl(gameId, image.code)} alt={image.label ?? image.code} />
        </div>
        <dl className="kv">
          <dt>Code</dt>
          <dd>
            <span className="mono cell-strong">{image.code}</span> <CopyButton value={image.code} />
          </dd>
          <dt>Status</dt>
          <dd><span className={STATUS_BADGE[image.status]}>{STATUS_LABEL[image.status]}</span></dd>
          <dt>Size</dt>
          <dd>{image.width}×{image.height} px · {num(Math.round(image.bytes / 1024))} KB to load</dd>
          {image.label ? (<><dt>Label</dt><dd>{image.label}</dd></>) : null}
          <dt>Uploader</dt>
          <dd className="mono">{image.uploaderId ?? '—'}</dd>
          <dt>Loads in game</dt>
          <dd>{num(image.loads)}{image.lastLoadAt ? ` · last ${relTime(image.lastLoadAt)}` : ''}</dd>
          <dt>Created</dt>
          <dd><TimeCell iso={image.createdAt} /></dd>
          <dt>Expires</dt>
          <dd>{image.expiresAt ? <TimeCell iso={image.expiresAt} /> : 'Never'}</dd>
          {image.reviewedAt ? (<><dt>Reviewed</dt><dd><TimeCell iso={image.reviewedAt} /></dd></>) : null}
        </dl>
      </div>
    </Modal>
  );
}

const readAsBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(String(r.result));
    r.onerror = () => reject(r.error);
    r.readAsDataURL(file);
  });

function UploadDialog({ gameId, onClose, onDone }: { gameId: string; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [file, setFile] = useState<File | null>(null);
  const [url, setUrl] = useState('');
  const [label, setLabel] = useState('');
  const { busy, error, submit } = useSubmit(async () => {
    const body = file ? { data: await readAsBase64(file) } : { url: url.trim() };
    const r = await api.uploadImage(gameId, { ...body, ...(label.trim() ? { label: label.trim() } : {}) });
    toast.success(r.duplicate ? `That picture already has the code ${r.code}.` : `Created code ${r.code}${r.status === 'pending' ? ', waiting for approval' : ''}.`);
    onDone();
  });
  const pick = (e: ChangeEvent<HTMLInputElement>) => setFile(e.target.files?.[0] ?? null);
  return (
    <FormDialog title="Upload image" submitLabel="Create code" busy={busy} error={error} disabled={!file && !/^https:\/\//.test(url.trim())} onSubmit={submit} onClose={onClose}>
      <div className="field">
        <label className="label" htmlFor="iu-f">File</label>
        <input id="iu-f" className="input" type="file" accept="image/png,image/jpeg,image/webp,image/gif,image/avif" onChange={pick} />
        <span className="hint">PNG, JPEG, WebP, GIF or AVIF up to 8 MB.</span>
      </div>
      <div className="field">
        <label className="label" htmlFor="iu-u">Or an https link</label>
        <input id="iu-u" className="input" value={url} onChange={(e) => setUrl(e.target.value)} placeholder="https://cdn.discordapp.com/attachments/…" disabled={!!file} />
      </div>
      <div className="field">
        <label className="label" htmlFor="iu-l">Label (optional)</label>
        <input id="iu-l" className="input" value={label} maxLength={100} onChange={(e) => setLabel(e.target.value)} placeholder="Clan flag" />
      </div>
    </FormDialog>
  );
}

/** 3600 -> "1 hour", 5400 -> "90 minutes". */
function duration(secs: number): string {
  if (secs % 86400 === 0) return secs === 86400 ? '1 day' : `${secs / 86400} days`;
  if (secs % 3600 === 0) return secs === 3600 ? '1 hour' : `${secs / 3600} hours`;
  const m = Math.round(secs / 60);
  return m === 1 ? '1 minute' : `${m} minutes`;
}

function RulesDialog({ gameId, current, onClose, onDone }: { gameId: string; current: ImageSettings; onClose: () => void; onDone: () => void }) {
  const toast = useToast();
  const [requireApproval, setRequireApproval] = useState(current.requireApproval);
  const [maxSize, setMaxSize] = useState(String(current.maxSize));
  const [maxImages, setMaxImages] = useState(String(current.maxImages));
  const [perDay, setPerDay] = useState(String(current.perUploaderPerDay));
  const [ttlMin, setTtlMin] = useState(String(Math.round(current.ttlSeconds / 60)));
  const [keepLatest, setKeepLatest] = useState(current.keepLatest);
  const size = Number(maxSize);
  const total = Number(maxImages);
  const day = Number(perDay);
  const ttl = Number(ttlMin);
  const valid =
    Number.isInteger(size) && size >= 16 && size <= 1024 && Number.isInteger(total) && total >= 1 && Number.isInteger(day) && day >= 0 &&
    Number.isInteger(ttl) && ttl >= 0 && ttl <= 43200;
  const { busy, error, submit } = useSubmit(async () => {
    await api.putImageSettings(gameId, { requireApproval, maxSize: size, maxImages: total, perUploaderPerDay: day, ttlSeconds: ttl * 60, keepLatest });
    toast.success('Image rules saved.');
    onDone();
  });
  return (
    <FormDialog title="Image rules" submitLabel="Save" busy={busy} error={error} disabled={!valid} onSubmit={submit} onClose={onClose}>
      <label className="check">
        <input type="checkbox" checked={requireApproval} onChange={(e) => setRequireApproval(e.target.checked)} />
        Review every new image before its code works in game
      </label>
      <span className="hint">Images shown this way skip Roblox moderation, so what appears in your game is your responsibility.</span>
      <div className="field">
        <label className="label" htmlFor="ir-s">Max size (px, longest side)</label>
        <input id="ir-s" className="input input-num" type="number" min={16} max={1024} value={maxSize} onChange={(e) => setMaxSize(e.target.value)} />
        <span className="hint">1024 is Roblox's limit. Smaller loads faster and uses less memory on phones: 256 is a good default.</span>
      </div>
      <div className="row" style={{ alignItems: 'flex-start' }}>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="ir-t">Max images stored</label>
          <input id="ir-t" className="input input-num" type="number" min={1} value={maxImages} onChange={(e) => setMaxImages(e.target.value)} />
        </div>
        <div className="field" style={{ flex: 1 }}>
          <label className="label" htmlFor="ir-d">Per uploader per day</label>
          <input id="ir-d" className="input input-num" type="number" min={0} value={perDay} onChange={(e) => setPerDay(e.target.value)} />
          <span className="hint">0 = no limit.</span>
        </div>
      </div>
      <div className="field">
        <label className="label" htmlFor="ir-e">Codes expire after (minutes)</label>
        <input id="ir-e" className="input input-num" type="number" min={0} max={43200} value={ttlMin} onChange={(e) => setTtlMin(e.target.value)} />
        <span className="hint">
          Time a player has to type the code in game. Expired codes are deleted with their pixels. 60 = 1 hour, 0 = never expire. Applies to new codes.
        </span>
      </div>
      <label className="check">
        <input type="checkbox" checked={keepLatest} onChange={(e) => setKeepLatest(e.target.checked)} />
        One picture per uploader: a new one deletes their previous code
      </label>
    </FormDialog>
  );
}
