import 'fake-indexeddb/auto';
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { App } from '../src/App';
import { SERVER_LOG_KEY } from '../src/runtime';

function installAsyncFakeLocks() {
  let held = false;
  const fakeLocks = {
    request: async (
      _name: string,
      opts: { ifAvailable?: boolean },
      cb: (lock: unknown) => Promise<void>,
    ) => {
      if (opts.ifAvailable && held) {
        await cb(null);
        return;
      }
      held = true;
      try {
        await cb({ name: _name });
      } finally {
        // Simulate browser's asynchronous lock release
        await new Promise((r) => setTimeout(r, 10));
        held = false;
      }
    },
  };
  Object.defineProperty(globalThis.navigator, 'locks', {
    configurable: true,
    value: fakeLocks,
  });
}

afterEach(() => {
  cleanup();
});

beforeEach(() => {
  localStorage.clear();
  installAsyncFakeLocks();
});

describe('demo App UI', () => {
  it('renders two devices under StrictMode, supports draft Guardar/Cancelar (1 undo) and optimistic reject', async () => {
    render(
      <StrictMode>
        <App />
      </StrictMode>,
    );

    await waitFor(() => {
      expect(screen.getByText('Dispositivo A')).toBeTruthy();
      expect(screen.getByText('Dispositivo B')).toBeTruthy();
    });

    // Create note on Device A
    const titleInput = screen.getAllByPlaceholderText('Título')[0];
    const bodyInput = screen.getAllByPlaceholderText('Contenido')[0];
    fireEvent.change(titleInput, { target: { value: 'Nota 1' } });
    fireEvent.change(bodyInput, { target: { value: 'Cuerpo' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Crear nota' })[0]);

    expect(screen.getByText('Nota 1')).toBeTruthy();

    // Edit in draft -> Cancelar leaves main untouched
    fireEvent.click(screen.getAllByRole('button', { name: 'Editar' })[0]);
    const draftTitle = screen.getByLabelText('Título borrador');
    fireEvent.change(draftTitle, { target: { value: 'Cancelado' } });
    fireEvent.click(screen.getByRole('button', { name: 'Cancelar' }));
    expect(screen.queryByText('Cancelado')).toBeNull();
    expect(screen.getByText('Nota 1')).toBeTruthy();

    // Edit in draft -> Guardar merges, and 1 Undo reverts
    fireEvent.click(screen.getAllByRole('button', { name: 'Editar' })[0]);
    fireEvent.change(screen.getByLabelText('Título borrador'), { target: { value: 'Editado' } });
    fireEvent.click(screen.getByRole('button', { name: 'Guardar' }));
    expect(screen.getByText('Editado')).toBeTruthy();

    fireEvent.click(screen.getAllByRole('button', { name: 'Undo' })[0]);
    expect(screen.getByText('Nota 1')).toBeTruthy();

    // Optimistic pin with simulated server failure -> rolls back
    fireEvent.click(screen.getAllByLabelText('Simular fallo al fijar')[0]);
    await act(async () => {
      fireEvent.click(screen.getAllByRole('button', { name: 'Fijar' })[0]);
    });
    await waitFor(() => {
      expect(screen.getAllByRole('button', { name: 'Fijar' })[0]).toBeTruthy();
    });

    // Reset demo with in-page confirmation
    fireEvent.click(screen.getByRole('button', { name: 'Reiniciar demo' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar reinicio' }));
    });
    await waitFor(() => {
      expect(screen.queryByText('Nota 1')).toBeNull();
    });
  });

  it('shows error banner and Reiniciar demo when server log in localStorage is corrupt', async () => {
    localStorage.setItem(SERVER_LOG_KEY, '{broken');
    render(<App />);

    await waitFor(() => {
      expect(screen.getByRole('alert').textContent).toMatch(/corrupt|servidor/i);
    });
    expect(localStorage.getItem(SERVER_LOG_KEY)).toBe('{broken');

    fireEvent.click(screen.getByRole('button', { name: 'Reiniciar demo' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirmar reinicio' }));
    });

    await waitFor(() => {
      expect(screen.getByText('Dispositivo A')).toBeTruthy();
    });
  });

  it('keeps single open draft, disables Editar on other notes, and keeps Cancelar visible when edited note is deleted', async () => {
    render(<App />);

    await waitFor(() => {
      expect(screen.getByText('Dispositivo A')).toBeTruthy();
    });

    // Create two notes on Device A
    const titleInput = screen.getAllByPlaceholderText('Título')[0];
    fireEvent.change(titleInput, { target: { value: 'Nota A' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Crear nota' })[0]);

    // Open draft on Nota A
    fireEvent.click(screen.getAllByRole('button', { name: 'Editar' })[0]);
    expect(screen.getByLabelText('Título borrador')).toBeTruthy();

    // Create Nota B while draft is open
    fireEvent.change(titleInput, { target: { value: 'Nota B' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'Crear nota' })[0]);

    // Editar buttons on Device A must be disabled with explanation
    const editButtons = screen.getAllByRole('button', { name: 'Editar' });
    expect((editButtons[0] as HTMLButtonElement).disabled).toBe(true);
    expect((editButtons[1] as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/borrador abierto/i)).toBeTruthy();

    // Delete Nota A while it is being edited in draft
    fireEvent.click(screen.getAllByRole('button', { name: 'Borrar' })[0]);

    // Editor and Cancelar stay visible with warning, and Cancelar closes the draft
    expect(screen.getByText(/eliminada/i)).toBeTruthy();
    const cancelBtn = screen.getByRole('button', { name: 'Cancelar' });
    expect(cancelBtn).toBeTruthy();
    fireEvent.click(cancelBtn);
    expect(screen.queryByRole('button', { name: 'Cancelar' })).toBeNull();
  });
});
