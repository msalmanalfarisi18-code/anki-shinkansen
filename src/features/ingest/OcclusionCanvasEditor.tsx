import React, { useRef, useState } from 'react';
import { Loader2, Plus, Sparkles, Trash2 } from 'lucide-react';
import type { OcclusionMask } from '../../types/anki';

interface OcclusionCanvasEditorProps {
  imageDataUrl: string;
  masks: OcclusionMask[];
  onChange: (masks: OcclusionMask[]) => void;
  onAutoDetect?: () => Promise<void>;
  isDetecting?: boolean;
}

const BOX_COLORS = [
  '#f59e0b',
  '#10b981',
  '#38bdf8',
  '#f43f5e',
  '#a78bfa',
  '#fb923c',
  '#2dd4bf',
  '#e879f9',
];

export default function OcclusionCanvasEditor({
  imageDataUrl,
  masks,
  onChange,
  onAutoDetect,
  isDetecting = false,
}: OcclusionCanvasEditorProps) {
  const svgRef = useRef<SVGSVGElement | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [drawingStart, setDrawingStart] = useState<{ x: number; y: number } | null>(null);
  const [drawingCurr, setDrawingCurr] = useState<{ x: number; y: number } | null>(null);
  const [nextClozeIndex, setNextClozeIndex] = useState<number>(
    masks.length > 0 ? Math.max(...masks.map(m => m.clozeIndex)) + 1 : 1
  );

  const getNormPoint = (e: React.PointerEvent<SVGSVGElement>) => {
    const rect = svgRef.current?.getBoundingClientRect();
    if (!rect || rect.width === 0 || rect.height === 0) return { x: 0, y: 0 };
    const x = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
    const y = Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height));
    return { x, y };
  };

  const handlePointerDown = (e: React.PointerEvent<SVGSVGElement>) => {
    if ((e.target as SVGElement).dataset?.maskId) {
      return;
    }
    const pt = getNormPoint(e);
    setSelectedId(null);
    setDrawingStart(pt);
    setDrawingCurr(pt);
    (e.target as SVGElement).setPointerCapture?.(e.pointerId);
  };

  const handlePointerMove = (e: React.PointerEvent<SVGSVGElement>) => {
    if (!drawingStart) return;
    setDrawingCurr(getNormPoint(e));
  };

  const handlePointerUp = () => {
    if (!drawingStart || !drawingCurr) return;
    const x = Math.min(drawingStart.x, drawingCurr.x);
    const y = Math.min(drawingStart.y, drawingCurr.y);
    const width = Math.abs(drawingCurr.x - drawingStart.x);
    const height = Math.abs(drawingCurr.y - drawingStart.y);

    setDrawingStart(null);
    setDrawingCurr(null);

    if (width < 0.02 || height < 0.02) return;

    const newMask: OcclusionMask = {
      id: `mask-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      label: `Label ${nextClozeIndex}`,
      clozeIndex: nextClozeIndex,
      x: Number(x.toFixed(4)),
      y: Number(y.toFixed(4)),
      width: Number(width.toFixed(4)),
      height: Number(height.toFixed(4)),
    };
    onChange([...masks, newMask]);
    setSelectedId(newMask.id);
    setNextClozeIndex(n => n + 1);
  };

  const selectedMask = masks.find(m => m.id === selectedId) || null;

  return (
    <div className="space-y-3">
      {/* Toolbar */}
      <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {onAutoDetect && (
            <button
              type="button"
              onClick={onAutoDetect}
              disabled={isDetecting}
              className="inline-flex items-center space-x-1.5 px-3 py-1.5 rounded-lg bg-cyan-500/20 hover:bg-cyan-500/30 border border-cyan-700/50 text-cyan-300 font-semibold transition disabled:opacity-40"
            >
              {isDetecting ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>Auto-Deteksi Label (AI)</span>
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              setNextClozeIndex(masks.length > 0 ? Math.max(...masks.map(m => m.clozeIndex)) + 1 : 1)
            }
            className="inline-flex items-center space-x-1 px-2.5 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 border border-zinc-700 text-zinc-200"
            title="Increment indeks cloze untuk kotak berikutnya"
          >
            <Plus className="w-3 h-3" />
            <span>Grup c{nextClozeIndex}</span>
          </button>
          <span className="text-[11px] font-mono text-zinc-500">{masks.length} kotak</span>
        </div>

        {masks.length > 0 && (
          <button
            type="button"
            onClick={() => {
              onChange([]);
              setSelectedId(null);
              setNextClozeIndex(1);
            }}
            className="text-[11px] text-rose-400 hover:text-rose-300 font-semibold"
          >
            Hapus Semua
          </button>
        )}
      </div>

      {/* Canvas */}
      <div className="relative rounded-xl overflow-hidden border border-zinc-800 bg-black select-none touch-none">
        <img src={imageDataUrl} alt="Occlusion editor" className="w-full h-auto block pointer-events-none" />
        <svg
          ref={svgRef}
          viewBox="0 0 1 1"
          preserveAspectRatio="none"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          className="absolute inset-0 w-full h-full cursor-crosshair"
        >
          {masks.map(m => {
            const color = BOX_COLORS[(m.clozeIndex - 1) % BOX_COLORS.length];
            const isSel = m.id === selectedId;
            return (
              <g key={m.id} data-mask-id={m.id}>
                <rect
                  data-mask-id={m.id}
                  x={m.x}
                  y={m.y}
                  width={m.width}
                  height={m.height}
                  fill={color}
                  fillOpacity={isSel ? 0.65 : 0.45}
                  stroke={isSel ? '#ffffff' : color}
                  strokeWidth={isSel ? 0.008 : 0.004}
                  onClick={ev => {
                    ev.stopPropagation();
                    setSelectedId(m.id);
                  }}
                />
                <text
                  data-mask-id={m.id}
                  x={m.x + 0.008}
                  y={Math.min(0.99, m.y + Math.min(m.height * 0.65, 0.032))}
                  fill="#000000"
                  fontSize="0.024"
                  fontWeight="bold"
                  pointerEvents="none"
                >
                  c{m.clozeIndex}
                </text>
              </g>
            );
          })}

          {drawingStart && drawingCurr && (
            <rect
              x={Math.min(drawingStart.x, drawingCurr.x)}
              y={Math.min(drawingStart.y, drawingCurr.y)}
              width={Math.abs(drawingCurr.x - drawingStart.x)}
              height={Math.abs(drawingCurr.y - drawingStart.y)}
              fill="rgba(52,211,153,0.3)"
              stroke="#34d399"
              strokeWidth="0.005"
              strokeDasharray="0.015 0.01"
            />
          )}
        </svg>
      </div>

      <p className="text-[11px] text-zinc-500">
        Seret pada gambar untuk menambah kotak penutup. Klik kotak untuk mengubah label atau grup <code className="text-zinc-300">cN</code>.
      </p>

      {/* Selected Mask Inspector */}
      {selectedMask && (
        <div className="bg-zinc-900/70 border border-zinc-800 rounded-xl p-3 flex flex-wrap items-center gap-2 text-xs">
          <input
            type="text"
            value={selectedMask.label || ''}
            onChange={e =>
              onChange(
                masks.map(m => (m.id === selectedMask.id ? { ...m, label: e.target.value } : m))
              )
            }
            placeholder="Label..."
            className="flex-1 min-w-[140px] px-2.5 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-100 outline-none focus:border-emerald-500"
          />
          <label className="inline-flex items-center space-x-1 text-zinc-400">
            <span>Grup c</span>
            <input
              type="number"
              min={1}
              max={50}
              value={selectedMask.clozeIndex}
              onChange={e => {
                const v = Math.max(1, parseInt(e.target.value, 10) || 1);
                onChange(
                  masks.map(m => (m.id === selectedMask.id ? { ...m, clozeIndex: v } : m))
                );
              }}
              className="w-14 px-2 py-1.5 rounded-lg bg-zinc-950 border border-zinc-800 text-zinc-100 font-mono outline-none focus:border-emerald-500"
            />
          </label>
          <button
            type="button"
            onClick={() => {
              onChange(masks.filter(m => m.id !== selectedMask.id));
              setSelectedId(null);
            }}
            className="p-1.5 rounded-lg bg-rose-950/60 hover:bg-rose-900/60 text-rose-300 border border-rose-800/50"
            title="Hapus kotak ini"
          >
            <Trash2 className="w-3.5 h-3.5" />
          </button>
        </div>
      )}
    </div>
  );
}
