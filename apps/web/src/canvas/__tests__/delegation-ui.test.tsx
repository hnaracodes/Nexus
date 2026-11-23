import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { Canvas } from '../Canvas.js';
import { EdgeInspector } from '../Inspector.js';
import type { Graph, Node } from '../graph.js';

const node = (id: string, name: string): Node => ({
  id,
  configName: id,
  displayName: name,
  provider: 'anthropic',
  model: null,
  x: 0,
  y: id === 'a' ? 0 : 200,
});

const graph: Graph = {
  nodes: [node('a', 'Lead'), node('b', 'Helper'), node('c', 'Next')],
  edges: [
    { from: 'a', to: 'b', kind: 'delegates' },
    { from: 'a', to: 'c' },
  ],
};

describe('delegation in the canvas', () => {
  it('draws a delegates edge dashed with a label, and a pipeline edge solid', () => {
    const { container } = render(<Canvas graph={graph} selectedNodeId={null} onSelect={vi.fn()} />);
    const del = container.querySelector('line[data-edge-to="b"]');
    const pipe = container.querySelector('line[data-edge-to="c"]');
    expect(del?.getAttribute('stroke-dasharray')).toBeTruthy();
    expect(del?.getAttribute('data-edge-kind')).toBe('delegates');
    expect(pipe?.getAttribute('stroke-dasharray')).toBeNull();
    expect(screen.getByText('delegates to')).toBeInTheDocument();
  });

  it('tags the lead and the helper on their cards', () => {
    render(<Canvas graph={graph} selectedNodeId={null} onSelect={vi.fn()} />);
    expect(screen.getByText('Lead · 1 helper')).toBeInTheDocument();
    expect(screen.getByText('Helper of Lead')).toBeInTheDocument();
  });

  it('offers the connection kind when editable, and reports a change', () => {
    const onKind = vi.fn();
    render(
      <Canvas
        graph={graph}
        selectedNodeId={null}
        onSelect={vi.fn()}
        onConnect={() => null}
        connectKind="pipeline"
        onConnectKindChange={onKind}
      />,
    );
    expect(screen.getByRole('radio', { name: 'Runs after' })).toBeChecked();
    fireEvent.click(screen.getByRole('radio', { name: 'Delegates to' }));
    expect(onKind).toHaveBeenCalledWith('delegates');
  });

  it('edge inspector switches the kind and shows the refusal', () => {
    const onChange = vi.fn().mockReturnValue('Nope, helpers are one level deep.');
    render(<EdgeInspector fromName="A" toName="B" onDelete={vi.fn()} onChangeKind={onChange} />);
    fireEvent.change(screen.getByLabelText('Connection type'), { target: { value: 'delegates' } });
    expect(onChange).toHaveBeenCalledWith('delegates');
    expect(screen.getByRole('alert')).toHaveTextContent('one level deep');
  });
});
