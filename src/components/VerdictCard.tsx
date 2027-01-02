import { useId } from "react";
import { useI18n, type Translate } from "@/lib/i18n";

export type VerdictCardProps = {
  eligibleIds: readonly string[];
  answers: readonly { id: string; decision: string; reason: string }[];
  votes: readonly { respondentId: string; answerId: string }[];
  splitReason?: string;
};

function verdict({ eligibleIds, votes, answers, splitReason }: VerdictCardProps, t: Translate) {
  const eligible = new Set(eligibleIds.filter(id => id.trim()));
  const choices = new Map(answers.map(answer => [answer.id, answer]));
  if (choices.size !== answers.length) return null;

  const respondents = new Map<string, string>();
  const counts = new Map<string, number>();
  for (const { respondentId, answerId } of votes) {
    if (!eligible.has(respondentId)) continue;
    if (!answerId.trim() || !choices.has(answerId)) return null;
    const previous = respondents.get(respondentId);
    // Conflicting votes have no reliable order in a snapshot.
    if (previous && previous !== answerId) return null;
    if (previous) continue;
    respondents.set(respondentId, answerId);
    counts.set(answerId, (counts.get(answerId) ?? 0) + 1);
  }

  const total = respondents.size;
  if (total < 2) return null;
  const [[id, count], other] = [...counts].sort((a, b) => b[1] - a[1]);
  const percent = count === total ? 100 : Math.min(99, Math.round(100 * count / total));
  if (count * 2 <= total) {
    const even = count * counts.size === total;
    return {
      share: t(even ? "room.equalShare" : "room.topShare", { percent }),
      decision: t("room.noMajority"),
      reason: splitReason,
    };
  }
  const answer = choices.get(id);
  if (!answer?.decision.trim() || !answer.reason.trim()) return null;
  const alternative = counts.size === 2 ? choices.get(other[0])?.decision.trim() : undefined;
  return { share: t("room.agreement", { percent }), decision: answer.decision, reason: answer.reason, alternative };
}

export function VerdictCard(props: VerdictCardProps) {
  const { t } = useI18n();
  const label = useId();
  const result = verdict(props, t);
  return result && (
    <section
      aria-labelledby={label}
      className="w-full min-w-0 max-w-[42rem] rounded-2xl border border-accent-border/30 bg-[color-mix(in_srgb,var(--color-accent)_8%,var(--color-app))] p-4 text-ink [overflow-wrap:anywhere] md:p-5"
    >
      <header className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-[12px]">
        <span id={label} className="font-semibold tracking-wider text-accent-text uppercase">{t("room.verdict")}</span>
        <span className="rounded-full bg-accent/12 px-2.5 py-0.5 font-medium text-accent-text tabular-nums">{result.share}</span>
      </header>
      <h2 className="mt-2 text-[15px] leading-[22px] font-semibold text-balance">{result.decision}</h2>
      {result.reason && <p className="mt-1 text-[13px] leading-[20px] text-pretty max-[720px]:text-[14px]">{result.reason}</p>}
      {result.alternative && (
        <p className="mt-2.5 text-[13px] leading-[20px] text-ink-secondary max-[720px]:text-[14px]">
          <span className="mr-2 font-semibold text-ink">{t("room.otherView")}</span>
          {result.alternative}
        </p>
      )}
    </section>
  );
}
