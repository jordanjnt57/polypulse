import { AlertTriangle, CheckCircle2, TrendingDown, TrendingUp, X, Zap } from 'lucide-react';
import type { ToastItem } from '../types';

interface ToastContainerProps {
  toasts: ToastItem[];
  onDismiss: (id: string) => void;
}

export function ToastContainer({ toasts, onDismiss }: ToastContainerProps) {
  if (toasts.length === 0) return null;

  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-4 right-4 z-50 flex w-full max-w-sm flex-col gap-2 px-4 sm:px-0"
    >
      {toasts.map((toast) => {
        const style =
          toast.kind === 'yes'
            ? {
                border: 'border-emerald-500/45',
                iconCls: 'text-emerald-400',
                Icon: TrendingUp,
              }
            : toast.kind === 'no'
              ? {
                  border: 'border-rose-500/45',
                  iconCls: 'text-rose-400',
                  Icon: TrendingDown,
                }
              : toast.kind === 'correlated'
                ? {
                    border: 'border-amber-500/60',
                    iconCls: 'text-amber-400',
                    Icon: Zap,
                  }
                : toast.kind === 'error'
                  ? {
                      border: 'border-rose-500/50',
                      iconCls: 'text-rose-400',
                      Icon: AlertTriangle,
                    }
                  : {
                      border: 'border-zinc-600',
                      iconCls: 'text-emerald-400',
                      Icon: CheckCircle2,
                    };

        const Icon = style.Icon;

        return (
          <div
            key={toast.id}
            className={`animate-slide-in pointer-events-auto flex items-start gap-3 rounded-lg border ${style.border} bg-[#18181b]/95 p-3 shadow-2xl shadow-black/70 backdrop-blur`}
          >
            <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${style.iconCls}`} />
            <div className="min-w-0 flex-1">
              <p className="text-xs font-semibold text-zinc-100">{toast.title}</p>
              <p className="mt-0.5 line-clamp-2 text-[11px] leading-snug text-zinc-400">
                {toast.message}
              </p>
            </div>
            <button
              type="button"
              onClick={() => onDismiss(toast.id)}
              className="rounded p-0.5 text-zinc-500 transition hover:text-zinc-200"
              aria-label="Dismiss notification"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
