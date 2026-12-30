import { ExternalLink, MessageSquareText, Zap } from 'lucide-react';
import type { SocialPost } from '../types';
import { formatExactTime, formatRelativeTime, formatUsd, truncate } from '../utils/format';

interface PostCardProps {
  post: SocialPost;
  nowSec: number;
  onFocusAnomaly: (anomalyId: string) => void;
}

export function PostCard({ post, nowSec, onFocusAnomaly }: PostCardProps) {
  const isCorrelated = post.is_correlated;
  const isHigh = post.confidence === 'HIGH';

  return (
    <article
      id={`post-${post.id}`}
      className={`animate-fade-in overflow-hidden rounded-lg border bg-[#18181b] transition ${
        isCorrelated
          ? 'border-amber-500/60 shadow-lg shadow-amber-500/5'
          : 'border-[#27272a] hover:border-zinc-700'
      }`}
    >
      {isCorrelated && <div className="h-[2px] w-full bg-amber-500" />}

      <div className="p-3.5">
        {/* Header Row */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="text-xs font-semibold text-zinc-100">{post.author}</span>
            {post.is_simulated && (
              <span className="rounded border border-zinc-600/70 bg-zinc-800 px-1.5 py-0.5 font-mono text-[10px] font-medium uppercase text-zinc-300">
                SIM
              </span>
            )}
          </div>

          <span
            className="font-mono text-[11px] text-zinc-500 tabular-nums"
            title={`Published: ${formatExactTime(post.published_at)}`}
          >
            {formatRelativeTime(post.published_at, nowSec)}
          </span>
        </div>

        {/* Correlation Alert Badge */}
        {isCorrelated && (
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold tracking-wide text-amber-300">
              <Zap className="h-3 w-3" />
              CORRELATED ALERT
            </span>
            <span
              className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold tracking-wide ${
                isHigh
                  ? 'border-orange-500/50 bg-orange-500/20 text-orange-200'
                  : 'border-amber-500/30 bg-amber-500/10 text-amber-300/90'
              }`}
            >
              {post.confidence || 'MEDIUM'} CONFIDENCE
            </span>
          </div>
        )}

        {/* Post Body */}
        <p className="mt-2.5 text-[13px] leading-relaxed text-zinc-200">{post.content}</p>

        {/* Matched Keywords */}
        {isCorrelated && post.matched_keywords.length > 0 && (
          <div className="mt-2.5 flex flex-wrap items-center gap-1">
            <span className="mr-0.5 text-[10px] uppercase tracking-wider text-zinc-500">Match:</span>
            {post.matched_keywords.map((kw) => (
              <span
                key={kw}
                className="rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300"
              >
                #{kw}
              </span>
            ))}
          </div>
        )}

        {/* Linked Active Market Chips */}
        {isCorrelated && post.correlated_anomalies.length > 0 && (
          <div className="mt-3 space-y-1.5 border-t border-[#27272a] pt-2.5">
            <div className="text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              Linked Market Spikes ({post.correlated_anomalies.length})
            </div>
            <div className="flex flex-wrap gap-1.5">
              {post.correlated_anomalies.map((ref) => {
                const isYes = ref.side === 'YES';
                return (
                  <button
                    key={ref.anomaly_id}
                    type="button"
                    onClick={() => onFocusAnomaly(ref.anomaly_id)}
                    className={`group inline-flex max-w-full items-center gap-1.5 rounded-md border px-2 py-1 text-left text-[11px] transition ${
                      ref.confidence === 'HIGH'
                        ? 'border-amber-500/40 bg-[#09090b] text-zinc-200 hover:border-amber-400 hover:bg-amber-500/10'
                        : 'border-[#27272a] bg-[#09090b] text-zinc-300 hover:border-zinc-500 hover:bg-zinc-800/60'
                    }`}
                    title={`Jump to anomaly: ${ref.question} (${formatUsd(ref.total_vol)})`}
                  >
                    <span
                      className={`shrink-0 rounded px-1 py-0.2 font-mono text-[10px] font-semibold ${
                        isYes ? 'bg-emerald-500/20 text-emerald-300' : 'bg-rose-500/20 text-rose-300'
                      }`}
                    >
                      {ref.side}
                    </span>
                    <span className="truncate">{truncate(ref.question, 34)}</span>
                    <span className="shrink-0 font-mono text-[10px] text-zinc-500 tabular-nums">
                      {formatUsd(ref.total_vol, true)}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {/* Footer Metadata */}
        <div className="mt-2.5 flex items-center justify-between text-[11px] text-zinc-500">
          <span className="inline-flex items-center gap-1">
            <MessageSquareText className="h-3 w-3" />
            <span>{post.source === 'feed' ? 'Live Feed' : 'Simulator'}</span>
          </span>
          {post.url && (
            <a
              href={post.url}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1 text-zinc-400 transition hover:text-amber-300"
            >
              <span>Source</span>
              <ExternalLink className="h-3 w-3" />
            </a>
          )}
        </div>
      </div>
    </article>
  );
}
