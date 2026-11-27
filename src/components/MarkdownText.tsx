import { useEffect, useRef, useState, type ReactNode } from 'react';
import katex from 'katex';
import { Volume2, X, ZoomIn } from 'lucide-react';
import type { ImageOcclusionMeta } from '../types.js';

export function normalizeMediaUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('/media/')) {
    return `anki-media://localhost/${trimmed.slice('/media/'.length)}`;
  }
  if (trimmed.startsWith('anki-media://') && !trimmed.startsWith('anki-media://localhost/')) {
    return `anki-media://localhost/${trimmed.slice('anki-media://'.length)}`;
  }
  if (!trimmed.includes('://') && !trimmed.startsWith('data:') && !trimmed.startsWith('blob:')) {
    return `anki-media://localhost/${trimmed.replace(/^\/+/, '')}`;
  }
  return trimmed;
}

function renderKatexHtml(expr: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expr.trim(), {
      displayMode,
      trust: false,
      throwOnError: false,
      strict: 'ignore',
      maxExpand: 1000,
      macros: {},
    });
  } catch {
    return expr;
  }
}

function CardAudioPlayer({
  src,
  label,
  stopToken,
}: {
  src: string;
  label: string;
  stopToken: string;
}) {
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const prevStopRef = useRef(stopToken);

  useEffect(() => {
    if (prevStopRef.current !== stopToken) {
      prevStopRef.current = stopToken;
      const el = audioRef.current;
      if (el) {
        el.pause();
        try {
          el.currentTime = 0;
        } catch {
          // ignore if metadata not loaded yet
        }
      }
    }
  }, [stopToken]);

  useEffect(() => {
    return () => {
      const el = audioRef.current;
      if (el) {
        el.pause();
      }
    };
  }, []);

  return (
    <span className="card-audio-bar" title={label}>
      <Volume2 size={14} className="card-audio-ico" />
      <audio
        ref={audioRef}
        className="card-audio-el"
        controls
        preload="metadata"
        src={src}
      />
    </span>
  );
}

function OcclusionImage({
  src,
  alt,
  occlusion,
  revealed,
  onZoom,
}: {
  src: string;
  alt: string;
  occlusion?: ImageOcclusionMeta | null;
  revealed: boolean;
  onZoom: () => void;
}) {
  const [loaded, setLoaded] = useState(false);
  const matchesIo = Boolean(occlusion && src.endsWith(occlusion.image));
  const w = occlusion?.size?.[0] || 1000;
  const h = occlusion?.size?.[1] || 600;

  return (
    <div className="media-frame">
      <div className="io-stage" onClick={onZoom} role="button" tabIndex={0} title="点击放大查看原图">
        <img
          src={src}
          alt={alt}
          className="card-inline-img"
          style={{ opacity: matchesIo && !loaded ? 0 : 1 }}
          onLoad={() => setLoaded(true)}
        />
        {matchesIo && occlusion && (
          <svg
            className="io-overlay"
            viewBox={`0 0 ${w} ${h}`}
            preserveAspectRatio="none"
            aria-label="图像遮挡层"
          >
            {occlusion.masks.map((m) => {
              const isTarget = m.id === occlusion.target;
              const [rx, ry, rw, rh] = m.rect;
              if (revealed) {
                return (
                  <rect
                    key={m.id}
                    x={rx}
                    y={ry}
                    width={rw}
                    height={rh}
                    rx={Math.max(4, Math.round(Math.min(w, h) * 0.008))}
                    className={isTarget ? 'io-rect target-revealed' : 'io-rect other-revealed'}
                  />
                );
              }
              return (
                <g key={m.id}>
                  <rect
                    x={rx}
                    y={ry}
                    width={rw}
                    height={rh}
                    rx={Math.max(4, Math.round(Math.min(w, h) * 0.008))}
                    className={isTarget ? 'io-rect target-hidden' : 'io-rect other-hidden'}
                  />
                  {isTarget && (
                    <text
                      x={rx + rw / 2}
                      y={ry + rh / 2}
                      textAnchor="middle"
                      dominantBaseline="central"
                      fontSize={Math.max(14, Math.min(rw, rh) * 0.45)}
                      className="io-qmark"
                    >
                      ?
                    </text>
                  )}
                </g>
              );
            })}
          </svg>
        )}
        <span className="media-zoom-hint">
          <ZoomIn size={12} /> 放大
        </span>
      </div>
    </div>
  );
}

type BlockSegment =
  | { kind: 'text'; body: string }
  | { kind: 'math'; expr: string }
  | { kind: 'code'; code: string };

function splitTopLevelBlocks(raw: string): BlockSegment[] {
  const segments: BlockSegment[] = [];
  // Match fenced code blocks, $$...$$ block math, or \[...\] block math before line-splitting
  const blockRe = /```[a-zA-Z0-9_-]*\n([\s\S]*?)```|\$\$([\s\S]+?)\$\$|\\\[([\s\S]+?)\\\]/g;
  let last = 0;
  let match: RegExpExecArray | null;

  while ((match = blockRe.exec(raw)) !== null) {
    if (match.index > last) {
      segments.push({ kind: 'text', body: raw.slice(last, match.index) });
    }
    if (match[1] !== undefined) {
      segments.push({ kind: 'code', code: match[1] });
    } else {
      const expr = (match[2] ?? match[3] ?? '').trim();
      if (expr) {
        segments.push({ kind: 'math', expr });
      }
    }
    last = match.index + match[0].length;
  }

  if (last < raw.length) {
    segments.push({ kind: 'text', body: raw.slice(last) });
  }
  return segments;
}

export function MarkdownText({
  text,
  className,
  occlusion,
  revealed = true,
  cardKey = '',
}: {
  text: string;
  className?: string;
  occlusion?: ImageOcclusionMeta | null;
  revealed?: boolean;
  cardKey?: string;
}) {
  const [zoomSrc, setZoomSrc] = useState<string | null>(null);
  const stopToken = `${cardKey}:${revealed ? '1' : '0'}`;
  const blocks = splitTopLevelBlocks(text);

  const renderInline = (line: string, keyPrefix: string): ReactNode[] => {
    const nodes: ReactNode[] = [];
    // Order matters: inline code first, then images, audio tags, inline LaTeX \(...\) and $...$, then bold
    const regex =
      /(`[^`]+`|!\[[^\]]*\]\([^)]+\)|\[(?:音频|sound):\s*[^\]]+\]|\\\((?:\\.|[^\\)])+?\\\)|\$(?!\s)(?:\\.|[^$\\])+?(?<!\s)\$(?!\d)|\*\*[^*]+\*\*)/gi;
    let last = 0;
    let match: RegExpExecArray | null;
    let idx = 0;

    while ((match = regex.exec(line)) !== null) {
      if (match.index > last) {
        nodes.push(line.slice(last, match.index));
      }
      const token = match[0];

      if (token.startsWith('`')) {
        nodes.push(<code key={`${keyPrefix}-c-${idx++}`}>{token.slice(1, -1)}</code>);
      } else if (token.startsWith('![')) {
        const m = token.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
        if (m) {
          const url = normalizeMediaUrl(m[2]);
          nodes.push(
            <OcclusionImage
              key={`${keyPrefix}-img-${idx++}`}
              src={url}
              alt={m[1] || '卡片配图'}
              occlusion={occlusion}
              revealed={revealed}
              onZoom={() => setZoomSrc(url)}
            />
          );
        }
      } else if (/^\[(?:音频|sound):/i.test(token)) {
        const m = token.match(/^\[(?:音频|sound):\s*([^\]]+)\]$/i);
        if (m) {
          const rawFile = m[1].trim();
          const url = normalizeMediaUrl(rawFile);
          nodes.push(
            <CardAudioPlayer
              key={`${keyPrefix}-aud-${idx++}`}
              src={url}
              label={rawFile}
              stopToken={stopToken}
            />
          );
        }
      } else if (token.startsWith('\\(') && token.endsWith('\\)')) {
        const expr = token.slice(2, -2);
        nodes.push(
          <span
            key={`${keyPrefix}-im-${idx++}`}
            className="katex-inline"
            dangerouslySetInnerHTML={{ __html: renderKatexHtml(expr, false) }}
          />
        );
      } else if (token.startsWith('$') && token.endsWith('$') && token.length >= 3) {
        const expr = token.slice(1, -1);
        // Guard against currency ranges like "$5 to $10" accidentally spanning a sentence
        if (/^\d[\d,.]*\s+(?:to|and|or|至|到|-)\s/i.test(expr)) {
          nodes.push(token);
        } else {
          nodes.push(
            <span
              key={`${keyPrefix}-dm-${idx++}`}
              className="katex-inline"
              dangerouslySetInnerHTML={{ __html: renderKatexHtml(expr, false) }}
            />
          );
        }
      } else if (token.startsWith('**')) {
        nodes.push(<strong key={`${keyPrefix}-b-${idx++}`}>{token.slice(2, -2)}</strong>);
      } else {
        nodes.push(token);
      }

      last = match.index + token.length;
    }

    if (last < line.length) {
      nodes.push(line.slice(last));
    }
    return nodes;
  };

  return (
    <div className={className}>
      {blocks.map((seg, bi) => {
        if (seg.kind === 'math') {
          return (
            <div
              key={`b-${bi}`}
              className="katex-block"
              dangerouslySetInnerHTML={{ __html: renderKatexHtml(seg.expr, true) }}
            />
          );
        }
        if (seg.kind === 'code') {
          return (
            <pre key={`b-${bi}`} className="md-code-block">
              <code>{seg.code}</code>
            </pre>
          );
        }
        const lines = seg.body.split('\n');
        return lines.map((line, li) => {
          if (line.trim() === '') {
            if (li === 0 && bi > 0) return null;
            if (li === lines.length - 1 && bi < blocks.length - 1) return null;
            return <div key={`b-${bi}-l-${li}`} className="md-gap" />;
          }
          return (
            <p key={`b-${bi}-l-${li}`} className="md-line">
              {renderInline(line, `b${bi}l${li}`)}
            </p>
          );
        });
      })}

      {zoomSrc && (
        <div
          className="lightbox-backdrop"
          onClick={() => setZoomSrc(null)}
          role="dialog"
          aria-label="原图放大查看"
        >
          <button
            type="button"
            className="lightbox-close"
            aria-label="关闭放大预览"
            onClick={() => setZoomSrc(null)}
          >
            <X size={18} />
          </button>
          <div className="lightbox-stage" onClick={(e) => e.stopPropagation()}>
            <div className="io-stage lightbox-io">
              <img src={zoomSrc} alt="原图放大" className="lightbox-img" />
              {occlusion && zoomSrc.endsWith(occlusion.image) && (
                <svg
                  className="io-overlay"
                  viewBox={`0 0 ${occlusion.size[0]} ${occlusion.size[1]}`}
                  preserveAspectRatio="none"
                >
                  {occlusion.masks.map((m) => {
                    const isTarget = m.id === occlusion.target;
                    const [rx, ry, rw, rh] = m.rect;
                    return (
                      <rect
                        key={m.id}
                        x={rx}
                        y={ry}
                        width={rw}
                        height={rh}
                        rx={6}
                        className={
                          revealed
                            ? isTarget
                              ? 'io-rect target-revealed'
                              : 'io-rect other-revealed'
                            : isTarget
                              ? 'io-rect target-hidden'
                              : 'io-rect other-hidden'
                        }
                      />
                    );
                  })}
                </svg>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
