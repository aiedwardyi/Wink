import { cn } from "@/lib/cn";
import { reactionIcon } from "@/lib/reaction-icons";

/** Color icon for a reaction emoji; older marks with no icon keep the glyph. */
export function ReactionIcon({ emoji, size, className }: { emoji: string; size: number; className?: string }) {
  const src = reactionIcon(emoji);
  if (!src) return <span data-emoji={emoji} className={className}>{emoji}</span>;
  return <img data-emoji={emoji} src={src} alt="" aria-hidden draggable={false} className={cn("inline-block shrink-0", className)} style={{ width: size, height: size }} />;
}
