import { useMemo, useState } from 'react';
import { MessageSquareText } from 'lucide-react';
import type { SocialPost } from '../types';
import { PostCard } from './PostCard';

interface TruthFeedPanelProps {
  posts: SocialPost[];
  nowSec: number;
  onFocusAnomaly: (anomalyId: string) => void;
}

export function TruthFeedPanel({ posts, nowSec, onFocusAnomaly }: TruthFeedPanelProps) {
  const [filter, setFilter] = useState<'all' | 'correlated'>('all');

  const correlatedCount = useMemo(
    () => posts.filter((p) => p.is_correlated).length,
    [posts],
  );

  const visiblePosts = useMemo(() => {
    if (filter === 'correlated') return posts.filter((p) => p.is_correlated);
    return posts;
  }, [posts, filter]);

  return (
    <section
      aria-label="Truth Social & Correlation Feed"
      className="flex flex-col rounded-lg border border-[#27272a] bg-[#0f0f12]"
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#27272a] px-4 py-3">
        <div>
          <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-200">
            Truth Social &amp; Correlation Feed
          </h2>
          <p className="mt-0.5 text-[11px] text-zinc-500">
            Stage 2 matches against active TTL watchlists
          </p>
        </div>

        <div className="flex items-center gap-1 rounded-md border border-[#27272a] bg-[#09090b] p-0.5 text-[11px]">
          <button
            id="feed-filter-all"
            type="button"
            onClick={() => setFilter('all')}
            className={`rounded px-2 py-1 font-medium transition ${
              filter === 'all' ? 'bg-[#18181b] text-zinc-100' : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            All ({posts.length})
          </button>
          <button
            id="feed-filter-correlated"
            type="button"
            onClick={() => setFilter('correlated')}
            className={`rounded px-2 py-1 font-medium transition ${
              filter === 'correlated'
                ? 'bg-amber-500/20 text-amber-300'
                : 'text-zinc-400 hover:text-zinc-200'
            }`}
          >
            Correlated ({correlatedCount})
          </button>
        </div>
      </div>

      <div className="flex-1 space-y-3 p-4">
        {visiblePosts.length === 0 ? (
          <div className="flex flex-col items-center justify-center rounded-lg border border-dashed border-[#27272a] bg-[#18181b]/40 px-5 py-16 text-center">
            <div className="flex h-10 w-10 items-center justify-center rounded-full border border-[#27272a] bg-[#18181b] text-zinc-500">
              <MessageSquareText className="h-5 w-5" />
            </div>
            <h3 className="mt-3 text-sm font-medium text-zinc-200">
              {filter === 'correlated' ? 'No correlated alerts yet' : 'Waiting for incoming posts'}
            </h3>
            <p className="mt-1 max-w-xs text-xs text-zinc-500">
              Configure a feed URL in <span className="text-zinc-300">Settings</span> or trigger a
              test post via <span className="text-amber-300">Test Pipeline</span>.
            </p>
          </div>
        ) : (
          visiblePosts.map((post) => (
            <PostCard
              key={post.id}
              post={post}
              nowSec={nowSec}
              onFocusAnomaly={onFocusAnomaly}
            />
          ))
        )}
      </div>
    </section>
  );
}
