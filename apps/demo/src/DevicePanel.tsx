import { useEffect, useState, useSyncExternalStore } from 'react';
import {
  TrunkProvider,
  useBranch,
  useCollection,
  useHistory,
  usePending,
  useStore,
} from 'trunkstate-react';
import type { DeviceRuntime, Note } from './runtime';

function DeviceInner({ device }: { device: DeviceRuntime }) {
  const store = useStore();
  const notes = useCollection<Note>('notes');
  const history = useHistory();
  const branch = useBranch();
  const pending = usePending();

  const [online, setOnline] = useState(device.online);
  const [syncStatus, setSyncStatus] = useState(() => device.sync.status());
  const [title, setTitle] = useState('');
  const [body, setBody] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [failPin, setFailPin] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  const warningsCount = useSyncExternalStore(
    device.subscribeWarnings,
    () => device.warnings.length,
    () => device.warnings.length,
  );

  useEffect(() => {
    setSyncStatus(device.sync.status());
  }, [history.head, history.branches, warningsCount, device.sync]);

  const sortedNotes = [...notes.items].sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  );

  const handleCreate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!title.trim()) return;
    notes.insert({
      title: title.trim(),
      body: body.trim(),
      pinned: false,
      createdAt: Date.now(),
    });
    setTitle('');
    setBody('');
    setSyncStatus(device.sync.status());
  };

  const handleToggleOnline = () => {
    const next = !online;
    device.setOnline(next);
    setOnline(next);
  };

  const handleSync = async () => {
    setActionError(null);
    await device.sync.now();
    setSyncStatus(device.sync.status());
  };

  const handleTogglePin = async (note: Note) => {
    setActionError(null);
    try {
      await store.optimistic(
        (tx) => tx.collection<Note>('notes').update(note.id, { pinned: !note.pinned }),
        () =>
          new Promise<void>((resolve, reject) => {
            setTimeout(() => {
              if (failPin) reject(new Error('El servidor rechazó fijar la nota'));
              else resolve();
            }, 0);
          }),
      );
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
    setSyncStatus(device.sync.status());
  };

  const hasOpenDraft = branch.status === 'open';
  const draftCol = branch.branch && hasOpenDraft ? branch.collection<Note>('notes') : null;
  const draftNote = editingId && draftCol ? draftCol.get(editingId) : undefined;
  const mainNoteExists = editingId ? Boolean(notes.get(editingId)) : false;
  const undoBlockedByBarrier = history.head > 0 && !history.canUndo;

  const startDraft = (id: string) => {
    if (hasOpenDraft) return;
    branch.begin(`edit-${id}`);
    setEditingId(id);
  };

  const saveDraft = () => {
    branch.merge();
    setEditingId(null);
    setSyncStatus(device.sync.status());
  };

  const cancelDraft = () => {
    branch.discard();
    setEditingId(null);
  };

  const handleCheckout = (seq: number) => {
    setActionError(null);
    try {
      history.checkout(seq);
    } catch (err) {
      setActionError(err instanceof Error ? err.message : String(err));
    }
  };

  return (
    <section className="panel" aria-label={device.label}>
      <div className="row" style={{ justifyContent: 'space-between' }}>
        <h2 style={{ margin: 0 }}>{device.label}</h2>
        <div className="row">
          <button type="button" onClick={handleToggleOnline}>
            {online ? 'Online' : 'Offline'}
          </button>
          <button type="button" onClick={handleSync}>
            Sincronizar
          </button>
        </div>
      </div>

      <div className="row muted">
        <span>Cursor: {syncStatus.cursor}</span>
        <span>Cola: {syncStatus.pending}</span>
        <span>Pendientes optimistas: {pending.length}</span>
        <label className="row">
          <input
            type="checkbox"
            aria-label="Simular fallo al fijar"
            checked={failPin}
            onChange={(e) => setFailPin(e.target.checked)}
          />
          Simular fallo al fijar
        </label>
      </div>

      <div className="row">
        <button type="button" disabled={!history.canUndo} onClick={() => history.undo()}>
          Undo
        </button>
        <button type="button" disabled={!history.canRedo} onClick={() => history.redo()}>
          Redo
        </button>
        {undoBlockedByBarrier && (
          <span className="muted">Undo bloqueado por cambios remotos</span>
        )}
      </div>

      {actionError && (
        <div className="alert" role="status">
          {actionError}
        </div>
      )}

      {device.warnings.length > 0 && (
        <div className="alert">
          <strong>Avisos / errores ({warningsCount}):</strong>
          <ul style={{ margin: '4px 0 0', paddingLeft: 18 }}>
            {device.warnings.map((w, i) => (
              <li key={i}>{w}</li>
            ))}
          </ul>
        </div>
      )}

      <form className="row" onSubmit={handleCreate}>
        <input
          placeholder="Título"
          value={title}
          onChange={(e) => setTitle(e.target.value)}
        />
        <input
          placeholder="Contenido"
          value={body}
          onChange={(e) => setBody(e.target.value)}
        />
        <button type="submit">Crear nota</button>
      </form>

      {hasOpenDraft && draftCol && (
        <div className="note-card">
          <div className="row" style={{ justifyContent: 'space-between' }}>
            <strong>Borrador ({branch.branch?.name})</strong>
            <span className="muted">
              Hay un borrador abierto: guárdalo o cancélalo antes de editar otra nota.
            </span>
          </div>
          {draftNote && mainNoteExists ? (
            <div className="row" style={{ marginTop: 6 }}>
              <input
                aria-label="Título borrador"
                value={draftNote.title}
                onChange={(e) => draftCol.update(draftNote.id, { title: e.target.value })}
              />
              <input
                aria-label="Contenido borrador"
                value={draftNote.body}
                onChange={(e) => draftCol.update(draftNote.id, { body: e.target.value })}
              />
              <button type="button" onClick={saveDraft}>
                Guardar
              </button>
              <button type="button" onClick={cancelDraft}>
                Cancelar
              </button>
            </div>
          ) : (
            <div className="row" style={{ marginTop: 6 }}>
              <span className="alert">
                La nota que estás editando fue eliminada. Solo puedes cancelar este borrador.
              </span>
              <button type="button" onClick={cancelDraft}>
                Cancelar
              </button>
            </div>
          )}
        </div>
      )}

      <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
        {sortedNotes.map((n) => (
          <div key={n.id} className={`note-card ${n.pinned ? 'pinned' : ''}`}>
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <strong>{n.title}</strong>
              <div className="row">
                <button type="button" onClick={() => void handleTogglePin(n)}>
                  {n.pinned ? 'Desfijar' : 'Fijar'}
                </button>
                <button type="button" disabled={hasOpenDraft} onClick={() => startDraft(n.id)}>
                  Editar
                </button>
                <button type="button" onClick={() => notes.remove(n.id)}>
                  Borrar
                </button>
              </div>
            </div>
            {n.body && <p style={{ margin: '4px 0 0' }}>{n.body}</p>}
          </div>
        ))}
      </div>

      <details>
        <summary className="muted">
          Historial (head: {history.head}, tips: {history.tips.map((t) => t.seq).join(', ')}, ramas:{' '}
          {history.branches.length})
        </summary>
        <div className="row" style={{ marginTop: 6 }}>
          <button type="button" onClick={() => handleCheckout(0)}>
            Checkout ROOT (0)
          </button>
          {history.tips.map((t) => (
            <button key={t.seq} type="button" onClick={() => handleCheckout(t.seq)}>
              Checkout tip #{t.seq}
            </button>
          ))}
        </div>
        {history.branches.length > 0 && (
          <ul className="muted">
            {history.branches.map((b) => (
              <li key={b.id}>
                {b.name} [{b.status}] (base: {b.base}, head: {b.head})
              </li>
            ))}
          </ul>
        )}
      </details>
    </section>
  );
}

export function DevicePanel({ device }: { device: DeviceRuntime }) {
  return (
    <TrunkProvider store={device.store}>
      <DeviceInner device={device} />
    </TrunkProvider>
  );
}
