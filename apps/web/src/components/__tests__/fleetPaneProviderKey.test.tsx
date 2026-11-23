import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { FleetPane } from '../FleetPane.js';

/** Phase 22: an OpenAI/Gemini agent needs its own provider's key — never the room's Anthropic key. */
function setup(providerKeys: { openai: boolean; google: boolean }, save = vi.fn(async () => null as string | null)) {
  const onSpawn = vi.fn();
  render(
    <FleetPane agents={[]} focusedAgentId={null} onFocus={() => {}} onSpawn={onSpawn} onStop={() => {}} providerKeys={providerKeys} onSaveProviderKey={save} />,
  );
  fireEvent.click(screen.getByRole('button', { name: /Add agent/ }));
  fireEvent.change(screen.getByLabelText('Display name'), { target: { value: 'GPT' } });
  return { onSpawn, save };
}

describe('FleetPane provider keys', () => {
  it('asks for an OpenAI key when the room has none, saves it, then spawns', async () => {
    const { onSpawn, save } = setup({ openai: false, google: false });
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
    const keyField = screen.getByLabelText('OpenAI API key for this room');
    expect(keyField).toHaveAttribute('type', 'password');
    fireEvent.change(keyField, { target: { value: 'sk-proj-abc' } });
    fireEvent.click(screen.getByRole('button', { name: 'Spawn' }));
    await waitFor(() => expect(onSpawn).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith('openai', 'sk-proj-abc');
    expect(save.mock.invocationCallOrder[0]!).toBeLessThan(onSpawn.mock.invocationCallOrder[0]!);
  });

  it('does not spawn when the key is refused, and shows why', async () => {
    const save = vi.fn(async () => 'That is not an OpenAI API key (they begin with "sk-").');
    const { onSpawn } = setup({ openai: false, google: false }, save);
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
    fireEvent.change(screen.getByLabelText('OpenAI API key for this room'), { target: { value: 'nope' } });
    fireEvent.click(screen.getByRole('button', { name: 'Spawn' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/not an OpenAI API key/);
    expect(onSpawn).not.toHaveBeenCalled();
  });

  it('asks for nothing for Anthropic, or when the room already has that provider’s key', async () => {
    const { onSpawn, save } = setup({ openai: true, google: false });
    expect(screen.queryByLabelText(/API key for this room/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
    expect(screen.queryByLabelText(/API key for this room/)).toBeNull();
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'google' } });
    expect(screen.getByLabelText('Gemini (Google) API key for this room')).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Provider'), { target: { value: 'openai' } });
    fireEvent.click(screen.getByRole('button', { name: 'Spawn' }));
    await waitFor(() => expect(onSpawn).toHaveBeenCalledTimes(1));
    expect(save).not.toHaveBeenCalled();
  });
});
