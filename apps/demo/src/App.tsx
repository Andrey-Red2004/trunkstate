import { useEffect, useRef, useState } from 'react';
import { DevicePanel } from './DevicePanel';
import { createDemoRuntime, type DemoRuntime } from './runtime';

export function App() {
  const [runtime, setRuntime] = useState<DemoRuntime | null>(null);
  const [confirmReset, setConfirmReset] = useState(false);

  const bootRef = useRef<Promise<DemoRuntime> | null>(null);
  const activeRef = useRef<DemoRuntime | null>(null);
  const mountedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    if (!bootRef.current) {
      bootRef.current = createDemoRuntime();
    }
    bootRef.current.then((rt) => {
      activeRef.current = rt;
      if (mountedRef.current) {
        setRuntime(rt);
      }
    });

    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current && activeRef.current) {
          activeRef.current.dispose();
          activeRef.current = null;
          bootRef.current = null;
        }
      });
    };
  }, []);

  const handleConfirmReset = async () => {
    if (!runtime) return;
    await runtime.reset();
    await runtime.dispose();
    setConfirmReset(false);
    setRuntime(null);
    const next = await createDemoRuntime();
    activeRef.current = next;
    bootRef.current = Promise.resolve(next);
    if (mountedRef.current) {
      setRuntime(next);
    }
  };

  if (!runtime) {
    return <div className="app-shell">Cargando dispositivos...</div>;
  }

  return (
    <div className="app-shell">
      <header className="app-header">
        <h1 style={{ margin: 0 }}>trunkstate — Demo de notas</h1>
        <div className="row">
          {runtime.status !== 'locked' && !confirmReset && (
            <button type="button" onClick={() => setConfirmReset(true)}>
              Reiniciar demo
            </button>
          )}
          {confirmReset && (
            <div className="row">
              <span>¿Confirmar reinicio?</span>
              <button type="button" onClick={() => void handleConfirmReset()}>
                Confirmar reinicio
              </button>
              <button type="button" onClick={() => setConfirmReset(false)}>
                Cancelar reinicio
              </button>
            </div>
          )}
        </div>
      </header>

      {(runtime.status === 'error' || runtime.status === 'locked') && (
        <div className="alert" role="alert">
          {runtime.error}
        </div>
      )}

      {runtime.status === 'ready' && runtime.devices && (
        <main className="devices-grid">
          <DevicePanel device={runtime.devices[0]} />
          <DevicePanel device={runtime.devices[1]} />
        </main>
      )}
    </div>
  );
}
