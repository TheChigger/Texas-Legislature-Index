import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ZoomIn, ZoomOut, RotateCcw, ArrowUpRight, Search, X, Crosshair } from 'lucide-react';
import type { NetworkEdge, NetworkGraph, NetworkLayer, NetworkNode } from '../types.ts';
import { SavedSearchesBar } from './SavedSearchesBar.tsx';

interface NetworkMapViewProps {
  activeSession: string;
  focusEntityId: string;
  onClearFocus: () => void;
  onOpenBill: (billId: string) => void;
  onOpenPolitician: (polId: string) => void;
  refreshSignal: number;
}

interface SimNode extends NetworkNode {
  x: number;
  y: number;
  vx: number;
  vy: number;
}

const LAYER_META: Array<{ id: NetworkLayer; label: string; color: string; dashed?: boolean }> = [
  { id: 'sponsorship', label: 'Authors & Co-Sponsors', color: '#1E3A5F' },
  { id: 'companion', label: 'Companions & Related Bills', color: '#9A3412', dashed: true },
  { id: 'committee', label: 'Standing Committees', color: '#14532D' },
  { id: 'public', label: 'TLO Public Witnesses', color: '#92400E' },
];

const QUICK_TOPICS = ['Confederate', 'Property Tax', 'Public Education', 'Grid'];

export const NetworkMapView: React.FC<NetworkMapViewProps> = ({
  activeSession,
  focusEntityId,
  onClearFocus,
  onOpenBill,
  onOpenPolitician,
  refreshSignal,
}) => {
  const [graph, setGraph] = useState<NetworkGraph | null>(null);
  const [loading, setLoading] = useState(false);
  const [searchInput, setSearchInput] = useState('');
  const [submittedQuery, setSubmittedQuery] = useState('');
  const [localFocusId, setLocalFocusId] = useState(focusEntityId || '');
  const [billLimit, setBillLimit] = useState(18);

  const [layers, setLayers] = useState<Record<NetworkLayer, boolean>>({
    sponsorship: true,
    companion: true,
    committee: true,
    public: true,
  });
  const [selectedNodeId, setSelectedNodeId] = useState<string>(focusEntityId || '');
  const [hopDepth, setHopDepth] = useState<'all' | '1' | '2'>('all');
  const [zoom, setZoom] = useState(1);
  const [pan, setPan] = useState({ x: 0, y: 0 });

  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const simNodesRef = useRef<SimNode[]>([]);
  const dragRef = useRef<{
    type: 'none' | 'pan' | 'node';
    nodeId?: string;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
  }>({ type: 'none', startX: 0, startY: 0, origPanX: 0, origPanY: 0 });

  useEffect(() => {
    if (focusEntityId) {
      setLocalFocusId(focusEntityId);
      setSelectedNodeId(focusEntityId);
      setSubmittedQuery('');
      setSearchInput('');
      setHopDepth('all');
    }
  }, [focusEntityId]);

  useEffect(() => {
    const params = new URLSearchParams();
    if (activeSession) params.set('session', activeSession);
    if (localFocusId) params.set('focusId', localFocusId);
    else if (submittedQuery) params.set('q', submittedQuery);
    params.set('limit', String(billLimit));

    let cancelled = false;
    setLoading(true);
    fetch(`/api/network?${params.toString()}`)
      .then((r) => r.json())
      .then((data: NetworkGraph) => {
        if (cancelled) return;
        setGraph(data);
        if (localFocusId && data.nodes.some((n) => n.id === localFocusId)) {
          setSelectedNodeId(localFocusId);
        } else if (selectedNodeId && !data.nodes.some((n) => n.id === selectedNodeId)) {
          setSelectedNodeId('');
        }
      })
      .catch(() => {})
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [activeSession, localFocusId, submittedQuery, billLimit, refreshSignal]);

  // Filter visible edges & nodes by active layers and optional ego-network hop depth
  const visible = useMemo(() => {
    if (!graph) return { nodes: [] as NetworkNode[], edges: [] as NetworkEdge[] };

    const activeEdges = graph.edges.filter((e) => layers[e.layer]);

    if (!selectedNodeId || hopDepth === 'all') {
      const connectedIds = new Set<string>();
      for (const e of activeEdges) {
        connectedIds.add(e.source);
        connectedIds.add(e.target);
      }
      const nodes = graph.nodes.filter(
        (n) => connectedIds.has(n.id) || n.id === selectedNodeId || n.kind === 'bill'
      );
      return { nodes, edges: activeEdges };
    }

    const maxHops = hopDepth === '1' ? 1 : 2;
    const reachable = new Set<string>([selectedNodeId]);
    let frontier = new Set<string>([selectedNodeId]);

    for (let h = 0; h < maxHops; h++) {
      const next = new Set<string>();
      for (const e of activeEdges) {
        if (frontier.has(e.source) && !reachable.has(e.target)) next.add(e.target);
        if (frontier.has(e.target) && !reachable.has(e.source)) next.add(e.source);
      }
      for (const id of next) reachable.add(id);
      frontier = next;
    }

    const filteredEdges = activeEdges.filter(
      (e) => reachable.has(e.source) && reachable.has(e.target)
    );
    const filteredNodes = graph.nodes.filter((n) => reachable.has(n.id));
    return { nodes: filteredNodes, edges: filteredEdges };
  }, [graph, layers, selectedNodeId, hopDepth]);

  // Draw a single crisp frame on demand
  const drawCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const nodes = simNodesRef.current;
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    const w = canvas.width;
    const h = canvas.height;

    ctx.clearRect(0, 0, w, h);
    ctx.fillStyle = '#FBF9F5';
    ctx.fillRect(0, 0, w, h);

    ctx.save();
    ctx.translate(w / 2 + pan.x, h / 2 + pan.y);
    ctx.scale(zoom, zoom);
    ctx.translate(-w / 2, -h / 2);

    // Draw Edges
    for (const e of visible.edges) {
      const s = nodeById.get(e.source);
      const t = nodeById.get(e.target);
      if (!s || !t) continue;

      const isHighlighted =
        selectedNodeId && (e.source === selectedNodeId || e.target === selectedNodeId);
      const dimOthers = Boolean(selectedNodeId) && !isHighlighted;

      ctx.save();
      ctx.globalAlpha = dimOthers ? 0.14 : isHighlighted ? 0.92 : 0.48;
      ctx.lineWidth = isHighlighted ? Math.max(1.8, e.weight * 0.7) : Math.max(1, e.weight * 0.45);
      if (e.layer === 'sponsorship') ctx.strokeStyle = '#1E3A5F';
      else if (e.layer === 'committee') ctx.strokeStyle = '#14532D';
      else if (e.layer === 'public') ctx.strokeStyle = '#92400E';
      else {
        ctx.strokeStyle = '#9A3412';
        ctx.setLineDash([5, 4]);
      }

      ctx.beginPath();
      ctx.moveTo(s.x, s.y);
      ctx.lineTo(t.x, t.y);
      ctx.stroke();

      if (isHighlighted && e.label) {
        ctx.setLineDash([]);
        ctx.fillStyle = '#181715';
        ctx.font = '500 9px "Roboto Mono", monospace';
        ctx.textAlign = 'center';
        ctx.fillText(e.label, (s.x + t.x) / 2, (s.y + t.y) / 2 - 4);
      }
      ctx.restore();
    }

    // Draw Nodes
    for (const n of nodes) {
      const isSelected = n.id === selectedNodeId;
      const isConnected =
        !selectedNodeId ||
        isSelected ||
        visible.edges.some(
          (e) =>
            (e.source === selectedNodeId && e.target === n.id) ||
            (e.target === selectedNodeId && e.source === n.id)
        );

      const radius = isSelected ? 11 : n.kind === 'committee' ? 9 : 8;
      ctx.save();
      ctx.globalAlpha = isConnected ? 1 : 0.25;

      if (n.kind === 'bill') {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(n.x - radius, n.y - radius * 0.8, radius * 2, radius * 1.6);
        ctx.lineWidth = isSelected ? 2.5 : 1.5;
        ctx.strokeStyle = '#1E3A5F';
        ctx.strokeRect(n.x - radius, n.y - radius * 0.8, radius * 2, radius * 1.6);
      } else if (n.kind === 'committee') {
        ctx.beginPath();
        for (let k = 0; k < 6; k++) {
          const ang = (Math.PI / 3) * k;
          const px = n.x + Math.cos(ang) * (radius + 1);
          const py = n.y + Math.sin(ang) * (radius + 1);
          if (k === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.closePath();
        ctx.fillStyle = '#DCFCE7';
        ctx.fill();
        ctx.lineWidth = isSelected ? 2.5 : 1.5;
        ctx.strokeStyle = '#14532D';
        ctx.stroke();
      } else if (n.kind === 'public_bloc') {
        ctx.beginPath();
        ctx.moveTo(n.x, n.y - radius - 2);
        ctx.lineTo(n.x + radius + 2, n.y + radius);
        ctx.lineTo(n.x - radius - 2, n.y + radius);
        ctx.closePath();
        ctx.fillStyle = '#FEF3C7';
        ctx.fill();
        ctx.lineWidth = isSelected ? 2.5 : 1.5;
        ctx.strokeStyle = '#92400E';
        ctx.stroke();
      } else {
        ctx.beginPath();
        ctx.arc(n.x, n.y, radius, 0, Math.PI * 2);
        ctx.fillStyle = n.party === 'D' ? '#1E3A5F' : '#181715';
        ctx.fill();
        if (isSelected) {
          ctx.lineWidth = 3;
          ctx.strokeStyle = '#9A3412';
          ctx.stroke();
        }
      }

      ctx.fillStyle = '#181715';
      ctx.font = isSelected ? '700 11px "Roboto", sans-serif' : '500 10px "Roboto", sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText(n.label, n.x, n.y + radius + 13);
      ctx.restore();
    }

    ctx.restore();
  }, [visible.edges, selectedNodeId, zoom, pan]);

  // Initialize node positions & run finite settling simulation (stops automatically — zero idle CPU)
  useEffect(() => {
    const width = 920;
    const height = 620;
    const prevMap = new Map(simNodesRef.current.map((n) => [n.id, n]));

    const kindAngles: Record<NetworkNode['kind'], number> = {
      politician: -Math.PI * 0.75,
      bill: -Math.PI * 0.15,
      committee: Math.PI * 0.3,
      public_bloc: Math.PI * 0.75,
    };

    const nextSim: SimNode[] = visible.nodes.map((n, i) => {
      const existing = prevMap.get(n.id);
      if (existing) {
        return { ...n, x: existing.x, y: existing.y, vx: 0, vy: 0 };
      }
      if (n.id === localFocusId) {
        return { ...n, x: width / 2, y: height / 2, vx: 0, vy: 0 };
      }
      const baseAngle = kindAngles[n.kind] + (i % 13) * 0.28;
      const r = 135 + (i % 5) * 34;
      return {
        ...n,
        x: width / 2 + Math.cos(baseAngle) * r,
        y: height / 2 + Math.sin(baseAngle) * r,
        vx: 0,
        vy: 0,
      };
    });
    simNodesRef.current = nextSim;

    let animId = 0;
    let tick = 0;
    const maxTicks = 140;

    const stepPhysics = () => {
      const nodes = simNodesRef.current;
      const nodeById = new Map(nodes.map((n) => [n.id, n]));
      const kRepel = 3100;

      for (let i = 0; i < nodes.length; i++) {
        const a = nodes[i];
        a.vx += (width / 2 - a.x) * 0.0028;
        a.vy += (height / 2 - a.y) * 0.0028;

        for (let j = i + 1; j < nodes.length; j++) {
          const b = nodes[j];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const distSq = dx * dx + dy * dy + 50;
          const force = kRepel / distSq;
          const dist = Math.sqrt(distSq);
          const fx = (dx / dist) * force;
          const fy = (dy / dist) * force;
          a.vx += fx;
          a.vy += fy;
          b.vx -= fx;
          b.vy -= fy;
        }
      }

      for (const e of visible.edges) {
        const s = nodeById.get(e.source);
        const t = nodeById.get(e.target);
        if (!s || !t) continue;
        const dx = t.x - s.x;
        const dy = t.y - s.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const targetLen = e.layer === 'companion' ? 140 : 118;
        const spring = (dist - targetLen) * 0.015;
        const fx = (dx / dist) * spring;
        const fy = (dy / dist) * spring;
        s.vx += fx;
        s.vy += fy;
        t.vx -= fx;
        t.vy -= fy;
      }

      for (const n of nodes) {
        if (dragRef.current.type === 'node' && dragRef.current.nodeId === n.id) continue;
        n.vx *= 0.8;
        n.vy *= 0.8;
        n.x = Math.max(48, Math.min(width - 48, n.x + n.vx));
        n.y = Math.max(48, Math.min(height - 48, n.y + n.vy));
      }

      drawCanvas();
      tick++;
      if (tick < maxTicks && nodes.length > 0) {
        animId = requestAnimationFrame(stepPhysics);
      }
    };

    if (nextSim.length > 0) {
      animId = requestAnimationFrame(stepPhysics);
    } else {
      drawCanvas();
    }

    return () => cancelAnimationFrame(animId);
  }, [visible.nodes, visible.edges, localFocusId]);

  // Redraw immediately when zoom, pan, or selectedNodeId changes (without restarting physics)
  useEffect(() => {
    drawCanvas();
  }, [drawCanvas]);

  const screenToWorld = (clientX: number, clientY: number) => {
    const canvas = canvasRef.current;
    if (!canvas) return { x: 0, y: 0 };
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    const sx = (clientX - rect.left) * scaleX;
    const sy = (clientY - rect.top) * scaleY;
    const w = canvas.width;
    const h = canvas.height;
    return {
      x: (sx - w / 2 - pan.x) / zoom + w / 2,
      y: (sy - h / 2 - pan.y) / zoom + h / 2,
    };
  };

  const handleMouseDown = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const pt = screenToWorld(e.clientX, e.clientY);
    const hit = simNodesRef.current.find((n) => {
      const dx = n.x - pt.x;
      const dy = n.y - pt.y;
      return dx * dx + dy * dy <= 16 * 16;
    });
    if (hit) {
      setSelectedNodeId(hit.id);
      dragRef.current = {
        type: 'node',
        nodeId: hit.id,
        startX: e.clientX,
        startY: e.clientY,
        origPanX: pan.x,
        origPanY: pan.y,
      };
    } else {
      dragRef.current = {
        type: 'pan',
        startX: e.clientX,
        startY: e.clientY,
        origPanX: pan.x,
        origPanY: pan.y,
      };
    }
  };

  const handleMouseMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (dragRef.current.type === 'pan') {
      setPan({
        x: dragRef.current.origPanX + (e.clientX - dragRef.current.startX),
        y: dragRef.current.origPanY + (e.clientY - dragRef.current.startY),
      });
    } else if (dragRef.current.type === 'node' && dragRef.current.nodeId) {
      const pt = screenToWorld(e.clientX, e.clientY);
      const node = simNodesRef.current.find((n) => n.id === dragRef.current.nodeId);
      if (node) {
        node.x = pt.x;
        node.y = pt.y;
        drawCanvas();
      }
    }
  };

  const handleMouseUp = () => {
    dragRef.current.type = 'none';
  };

  const handleSearchSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const q = searchInput.trim();
    setLocalFocusId('');
    setSelectedNodeId('');
    setHopDepth('all');
    setSubmittedQuery(q);
    if (focusEntityId) onClearFocus();
  };

  const handleClearSearch = () => {
    setSearchInput('');
    setSubmittedQuery('');
    setLocalFocusId('');
    setSelectedNodeId('');
    setHopDepth('all');
    setZoom(1);
    setPan({ x: 0, y: 0 });
    onClearFocus();
  };

  const handleFocusOnNode = (node: NetworkNode) => {
    if (node.kind === 'bill' || node.kind === 'politician') {
      setLocalFocusId(node.id);
      setSelectedNodeId(node.id);
      setSubmittedQuery('');
      setSearchInput('');
      setHopDepth('all');
      setPan({ x: 0, y: 0 });
    } else if (node.kind === 'committee') {
      setLocalFocusId('');
      setSelectedNodeId('');
      setSearchInput(node.entityId);
      setSubmittedQuery(node.entityId);
      setHopDepth('all');
      setPan({ x: 0, y: 0 });
    }
  };

  const selectedNode = useMemo(
    () => graph?.nodes.find((n) => n.id === selectedNodeId) ?? null,
    [graph, selectedNodeId]
  );

  const selectedConnections = useMemo(() => {
    if (!selectedNode) return [];
    const nodeById = new Map(graph?.nodes.map((n) => [n.id, n]) ?? []);
    return visible.edges
      .filter((e) => e.source === selectedNode.id || e.target === selectedNode.id)
      .map((e) => {
        const otherId = e.source === selectedNode.id ? e.target : e.source;
        return { edge: e, other: nodeById.get(otherId) };
      });
  }, [selectedNode, visible.edges, graph]);

  return (
    <div className="space-y-4">
      {/* Search & Focus Bar */}
      <div className="border border-[#DFD9CE] bg-[#FFFFFF] p-4 space-y-3">
        <form onSubmit={handleSearchSubmit} className="flex flex-wrap items-center gap-2.5">
          <div className="relative flex-1 min-w-[240px]">
            <Search className="w-4 h-4 text-[#78716C] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Graph any bill # (HB 407), legislator (Bucy), committee, or topic…"
              className="w-full pl-9 pr-8 py-2 border border-[#C5BDB0] bg-[#FBF9F5] text-sm text-[#181715] rounded focus:outline-none focus:border-[#9A3412]"
            />
            {(searchInput || submittedQuery || localFocusId) && (
              <button
                type="button"
                onClick={handleClearSearch}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#78716C] hover:text-[#181715] cursor-pointer"
                aria-label="Clear network search"
              >
                <X className="w-4 h-4" />
              </button>
            )}
          </div>

          <button
            type="submit"
            className="px-4 py-2 text-xs font-medium bg-[#181715] text-[#FBF9F5] rounded hover:bg-[#33312E] cursor-pointer"
          >
            Focus Graph
          </button>

          <select
            value={billLimit}
            onChange={(e) => setBillLimit(Number(e.target.value))}
            className="px-2.5 py-2 border border-[#C5BDB0] bg-[#FFFFFF] text-xs font-mono text-[#181715] rounded"
            aria-label="Maximum bills in graph"
          >
            <option value={10}>Up to 10 bills</option>
            <option value={18}>Up to 18 bills</option>
            <option value={28}>Up to 28 bills</option>
          </select>
        </form>

        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-[#78716C] mr-1">Quick focus:</span>
            {QUICK_TOPICS.map((topic) => (
              <button
                key={topic}
                type="button"
                onClick={() => {
                  setLocalFocusId('');
                  setSearchInput(topic);
                  setSubmittedQuery(topic);
                  setSelectedNodeId('');
                  setHopDepth('all');
                }}
                className={`px-2 py-0.5 rounded border text-[11px] cursor-pointer transition-colors ${
                  submittedQuery === topic
                    ? 'bg-[#9A3412] text-[#FBF9F5] border-[#9A3412]'
                    : 'bg-[#F4F0E8] text-[#181715] border-[#DFD9CE] hover:border-[#9A3412]'
                }`}
              >
                {topic}
              </button>
            ))}
          </div>

          {graph && (
            <span className="font-mono text-[11px] text-[#57534E] tabular-nums">
              Showing <strong className="text-[#181715]">{graph.focusLabel}</strong>
              {graph.totalMatchingBills > 0 && (
                <> · {graph.totalMatchingBills.toLocaleString()} total matching bills</>
              )}
            </span>
          )}
        </div>

        <SavedSearchesBar
          scope="network"
          currentQuery={submittedQuery || searchInput}
          currentFilters={{ limit: billLimit === 18 ? '' : String(billLimit) }}
          onApply={(q, f) => {
            setLocalFocusId('');
            setSearchInput(q);
            setSubmittedQuery(q);
            setSelectedNodeId('');
            setHopDepth('all');
            if (f.limit) setBillLimit(Number(f.limit) || 18);
          }}
          className="pt-2 border-t border-[#DFD9CE]"
        />
      </div>

      {/* Layer & Hop Controls Bar */}
      <div className="border border-[#DFD9CE] bg-[#F4F0E8] px-4 py-3 flex flex-wrap items-center justify-between gap-4">
        <div className="flex flex-wrap items-center gap-4">
          {LAYER_META.map((layer) => (
            <label
              key={layer.id}
              className="inline-flex items-center gap-2 text-xs font-medium text-[#181715] cursor-pointer"
            >
              <input
                type="checkbox"
                checked={layers[layer.id]}
                onChange={(e) =>
                  setLayers((prev) => ({ ...prev, [layer.id]: e.target.checked }))
                }
                className="w-3.5 h-3.5 accent-[#9A3412]"
              />
              <span
                className="inline-block w-4 h-0.5"
                style={{
                  backgroundColor: layer.dashed ? 'transparent' : layer.color,
                  borderTop: layer.dashed ? `2px dashed ${layer.color}` : 'none',
                }}
              />
              <span>{layer.label}</span>
            </label>
          ))}
        </div>

        <div className="flex flex-wrap items-center gap-3 text-xs">
          <select
            value={selectedNodeId}
            onChange={(e) => {
              setSelectedNodeId(e.target.value);
              if (!e.target.value) {
                setHopDepth('all');
              } else if (hopDepth === 'all') {
                setHopDepth('1');
              }
            }}
            className="px-2.5 py-1.5 bg-[#FFFFFF] border border-[#C5BDB0] rounded text-xs max-w-[220px]"
          >
            <option value="">All Visible Entities ({graph?.nodes.length ?? 0})</option>
            {graph?.nodes.map((n) => (
              <option key={n.id} value={n.id}>
                [{n.kind === 'public_bloc' ? 'WITNESS' : n.kind.toUpperCase()}] {n.label}
              </option>
            ))}
          </select>

          <div className="inline-flex border border-[#C5BDB0] bg-[#FFFFFF] rounded overflow-hidden">
            {[
              { id: 'all', label: 'Full Map' },
              { id: '1', label: '1-Hop' },
              { id: '2', label: '2-Hop' },
            ].map((h) => (
              <button
                key={h.id}
                type="button"
                onClick={() => setHopDepth(h.id as typeof hopDepth)}
                disabled={!selectedNodeId && h.id !== 'all'}
                className={`px-2.5 py-1 text-xs cursor-pointer disabled:opacity-40 ${
                  hopDepth === h.id ? 'bg-[#181715] text-[#FBF9F5]' : 'text-[#57534E]'
                }`}
              >
                {h.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Canvas + Inspector Split */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        <div className="lg:col-span-8 border border-[#DFD9CE] bg-[#FBF9F5] relative">
          <div className="px-4 py-2 border-b border-[#DFD9CE] bg-[#FFFFFF] flex items-center justify-between text-xs font-mono text-[#57534E] tabular-nums">
            <span>
              {loading
                ? 'Loading TLO network…'
                : `${visible.nodes.length} nodes · ${visible.edges.length} real TLO connections (drag nodes, click to inspect)`}
            </span>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => setZoom((z) => Math.min(2.2, z + 0.2))}
                className="p-1 hover:text-[#181715] cursor-pointer"
                aria-label="Zoom in"
              >
                <ZoomIn className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={() => setZoom((z) => Math.max(0.5, z - 0.2))}
                className="p-1 hover:text-[#181715] cursor-pointer"
                aria-label="Zoom out"
              >
                <ZoomOut className="w-4 h-4" />
              </button>
              <button
                type="button"
                onClick={handleClearSearch}
                className="p-1 hover:text-[#181715] cursor-pointer"
                aria-label="Reset network view"
              >
                <RotateCcw className="w-4 h-4" />
              </button>
            </div>
          </div>

          <canvas
            ref={canvasRef}
            width={920}
            height={620}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseUp}
            className="w-full h-[560px] block cursor-grab active:cursor-grabbing"
          />

          <div className="px-4 py-2 border-t border-[#DFD9CE] bg-[#FFFFFF] flex flex-wrap items-center gap-4 text-[11px] font-mono text-[#57534E]">
            <span>Shapes: ● Politician (Black R / Lapis D)</span>
            <span>■ Bill</span>
            <span>⬡ Standing Committee</span>
            <span>▲ TLO Witness Bloc</span>
          </div>
        </div>

        {/* Right Node Inspector */}
        <div className="lg:col-span-4 border border-[#DFD9CE] bg-[#FFFFFF]">
          <div className="px-4 py-3 border-b border-[#DFD9CE] bg-[#F4F0E8] text-xs font-medium text-[#181715]">
            Network Node Inspector
          </div>

          {!selectedNode ? (
            <div className="p-6 text-xs text-[#57534E] space-y-3">
              <p>
                Click any Legislator, Bill, Standing Committee, or Public Witness Bloc on the
                canvas to inspect its verified TLO connections—or search above to center the graph
                on any topic, bill, or author.
              </p>
              {graph && (
                <div className="pt-3 border-t border-[#DFD9CE] space-y-1.5 font-mono tabular-nums">
                  <div>Author & Co-Sponsor Edges: {graph.stats.sponsorshipEdges}</div>
                  <div>Companion & Related Bill Edges: {graph.stats.companionEdges}</div>
                  <div>Committee Referral Edges: {graph.stats.committeeEdges}</div>
                  <div>TLO Public Witness Edges: {graph.stats.publicEdges}</div>
                </div>
              )}
            </div>
          ) : (
            <div className="p-4 space-y-4">
              <div>
                <div className="text-[11px] font-mono uppercase text-[#9A3412]">
                  {selectedNode.kind === 'public_bloc'
                    ? 'TLO Public Witness Bloc'
                    : selectedNode.kind}
                </div>
                <h3 className="font-display text-lg font-bold text-[#181715] mt-0.5">
                  {selectedNode.label}
                </h3>
                <p className="text-xs text-[#57534E] mt-1">{selectedNode.subtitle}</p>

                <div className="mt-3 flex flex-wrap gap-2">
                  {(selectedNode.kind === 'bill' || selectedNode.kind === 'public_bloc') && (
                    <button
                      type="button"
                      onClick={() => onOpenBill(selectedNode.entityId)}
                      className="px-3 py-1.5 text-xs font-medium bg-[#181715] text-[#FBF9F5] rounded inline-flex items-center gap-1 cursor-pointer"
                    >
                      Open Bill Dossier <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {selectedNode.kind === 'politician' && (
                    <button
                      type="button"
                      onClick={() => onOpenPolitician(selectedNode.entityId)}
                      className="px-3 py-1.5 text-xs font-medium bg-[#181715] text-[#FBF9F5] rounded inline-flex items-center gap-1 cursor-pointer"
                    >
                      Open Politician Profile <ArrowUpRight className="w-3.5 h-3.5" />
                    </button>
                  )}
                  {selectedNode.kind !== 'public_bloc' && (
                    <button
                      type="button"
                      onClick={() => handleFocusOnNode(selectedNode)}
                      className="px-3 py-1.5 text-xs font-medium border border-[#C5BDB0] text-[#181715] hover:border-[#9A3412] rounded inline-flex items-center gap-1 cursor-pointer"
                    >
                      <Crosshair className="w-3.5 h-3.5" />
                      Center Graph Here
                    </button>
                  )}
                </div>
              </div>

              <div className="border-t border-[#DFD9CE] pt-3">
                <div className="text-xs font-mono text-[#57534E] mb-2 tabular-nums">
                  Connected Edges ({selectedConnections.length})
                </div>
                <div className="divide-y divide-[#F4F0E8] max-h-96 overflow-y-auto">
                  {selectedConnections.map(({ edge, other }) => {
                    const billCaption =
                      other?.kind === 'bill' && other.subtitle
                        ? other.subtitle.replace(/^[^·]+·\s*/, '')
                        : '';
                    return (
                      <button
                        key={edge.id}
                        type="button"
                        onClick={() => other && setSelectedNodeId(other.id)}
                        className="w-full py-2 text-left hover:bg-[#FBF9F5] cursor-pointer block"
                      >
                        <div className="flex items-center justify-between gap-2 text-xs">
                          <span className="font-medium text-[#181715] truncate">
                            {other?.label ?? edge.target}
                          </span>
                          <span className="font-mono text-[#9A3412] shrink-0">{edge.label}</span>
                        </div>
                        {billCaption && (
                          <div className="text-[11px] text-[#57534E] leading-snug line-clamp-2 mt-0.5">
                            {billCaption}
                          </div>
                        )}
                        {edge.meta && (
                          <div className="text-[10px] font-mono text-[#78716C] truncate mt-0.5">
                            {edge.meta}
                          </div>
                        )}
                      </button>
                    );
                  })}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
