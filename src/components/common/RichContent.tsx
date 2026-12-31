import React, { useMemo } from 'react';
import ReactMarkdown from 'react-markdown';
import katex from 'katex';

interface RichContentProps {
  text: string;
  className?: string;
}

type Segment =
  | { type: 'text'; content: string }
  | { type: 'math-inline'; content: string }
  | { type: 'math-block'; content: string };

function splitMathSegments(input: string): Segment[] {
  const segments: Segment[] = [];
  const regex = /(\$\$[\s\S]+?\$\$|\$(?!\s)(?:\\.|[^$\\])+(?<!\s)\$)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(input)) !== null) {
    if (match.index > lastIndex) {
      segments.push({ type: 'text', content: input.slice(lastIndex, match.index) });
    }
    const token = match[0];
    if (token.startsWith('$$') && token.endsWith('$$')) {
      segments.push({ type: 'math-block', content: token.slice(2, -2).trim() });
    } else {
      segments.push({ type: 'math-inline', content: token.slice(1, -1).trim() });
    }
    lastIndex = match.index + token.length;
  }

  if (lastIndex < input.length) {
    segments.push({ type: 'text', content: input.slice(lastIndex) });
  }
  return segments;
}

function renderLatex(expr: string, displayMode: boolean): string {
  try {
    return katex.renderToString(expr, { displayMode, throwOnError: false });
  } catch {
    return expr;
  }
}

export default function RichContent({ text, className = '' }: RichContentProps) {
  const segments = useMemo(() => splitMathSegments(text || ''), [text]);

  if (!text) return null;

  return (
    <div className={`space-y-1.5 break-words ${className}`}>
      {segments.map((seg, idx) => {
        if (seg.type === 'math-block') {
          return (
            <div
              key={idx}
              className="my-2 overflow-x-auto text-center"
              dangerouslySetInnerHTML={{ __html: renderLatex(seg.content, true) }}
            />
          );
        }
        if (seg.type === 'math-inline') {
          return (
            <span
              key={idx}
              dangerouslySetInnerHTML={{ __html: renderLatex(seg.content, false) }}
            />
          );
        }
        return (
          <ReactMarkdown
            key={idx}
            components={{
              p: ({ children }) => <span>{children}</span>,
              code: ({ children, className: codeClass }) =>
                codeClass ? (
                  <pre className="bg-zinc-900 border border-zinc-800 rounded-lg p-3 overflow-x-auto text-xs font-mono text-emerald-300 my-2 text-left">
                    <code>{children}</code>
                  </pre>
                ) : (
                  <code className="px-1.5 py-0.5 rounded bg-zinc-800 text-emerald-300 font-mono text-[0.9em]">
                    {children}
                  </code>
                ),
            }}
          >
            {seg.content}
          </ReactMarkdown>
        );
      })}
    </div>
  );
}

/**
 * Formats cloze text `{{c1::answer::hint}}` for front or back view of a specific cloze ordinal.
 */
export function renderClozeParts(
  text: string,
  activeOrd: number,
  reveal: boolean
): Array<{ type: 'text' | 'blank' | 'answer'; content: string }> {
  const parts: Array<{ type: 'text' | 'blank' | 'answer'; content: string }> = [];
  const regex = /\{\{c(\d+)::([^:}]+)(?:::([^}]+))?\}\}/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text || '')) !== null) {
    if (match.index > lastIndex) {
      parts.push({ type: 'text', content: text.slice(lastIndex, match.index) });
    }
    const ord = parseInt(match[1], 10);
    const answer = match[2];
    const hint = match[3];

    if (ord === activeOrd) {
      if (reveal) {
        parts.push({ type: 'answer', content: answer });
      } else {
        parts.push({ type: 'blank', content: hint ? `[${hint}]` : '[...]' });
      }
    } else {
      parts.push({ type: 'text', content: answer });
    }
    lastIndex = match.index + match[0].length;
  }

  if (lastIndex < (text || '').length) {
    parts.push({ type: 'text', content: text.slice(lastIndex) });
  }
  return parts;
}
