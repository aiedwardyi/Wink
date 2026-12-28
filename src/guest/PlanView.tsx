import { Check, ChevronRight, CircleCheck, Ellipsis } from "lucide-react";
import { useState } from "react";
import type { VisitorState } from "../../shared/visitors";
import { clock } from "./Line";
import { Face } from "./parts";
import type { Plan, Step } from "./plan-steps";
import type { Room } from "./room";
import { say } from "./words";
import "./plan-view.css";

type Kind = "card" | "row" | "old";

function StepRow({ step, kind, state, pictures }: { step: Step; kind: Kind; state: VisitorState; pictures: Room["pictures"] }) {
  const { owner, title, doneAt } = step;
  const live = step.state === "run";
  const face = <Face who={owner} state={state} pictures={pictures} size={kind === "card" ? 32 : 16} />;
  const said = say(live ? "planNow" : step.state === "done" ? "planDone" : "planNext");
  const time = doneAt !== undefined && step.state === "done" && <time dateTime={new Date(doneAt).toISOString()}>{clock.format(doneAt)}</time>;
  return (
    <li data-kind={kind} data-state={step.state}>
      <Dot />
      <div className="step">
        {kind === "card" && (live ? <span className="ring">{face}</span> : face)}
        <div>
          <b className={live ? "shimmer" : undefined}>{title}{live && <span className="sheen" aria-hidden="true"><span>{title}</span></span>}</b>
          <small>{kind !== "card" && face}{owner.name}</small>
        </div>
        {time}
        {kind === "card" ? <p>{live ? <Ellipsis size={15} aria-hidden /> : <CircleCheck size={15} aria-hidden />}{said}</p> : <span className="sr">{said}</span>}
      </div>
    </li>
  );
}

const Dot = () => (
  <svg className="dot" viewBox="-20 -20 40 40" width={40} height={40} aria-hidden="true">
    <circle className="halo" r={17} />
    <circle className="disc" r={13.8} />
    <circle className="arc" r={13.8} pathLength={100} />
    <path className="check" pathLength={100} d="M-5.7 .5-1.9 4.2 5.8-3.9" />
  </svg>
);

/** The goal and steps alone: the pane around it brings its title, edges and scrolling, and shows it only while planOf gives a plan. */
export function PlanView({ plan, state, pictures }: { plan: Plan; state: VisitorState; pictures: Room["pictures"] }) {
  const [unfolded, unfold] = useState(false);

  // With nothing left to do, the last finished step stays out.
  const cards = plan.open.length ? plan.open.filter((step) => step.state === "run") : plan.done.slice(0, 1);
  const pile = plan.open.length ? plan.done : plan.done.slice(1);
  const rest = plan.open.filter((step) => step.state !== "run");
  const running = plan.open.length ? cards.length : 0;
  const total = plan.open.length + plan.done.length;
  const at = plan.done.length + 1;
  const pill = running ? say("planStep", { at: running > 1 ? `${at}–${at + running - 1}` : at, total }) : plan.open.length ? say("planProgress", { done: plan.done.length, total }) : say("planAllDone");
  const rows = [
    ...(unfolded ? [...pile].reverse().map((step) => ({ step, kind: "old" as const })) : []),
    ...cards.map((step) => ({ step, kind: "card" as const })), ...rest.map((step) => ({ step, kind: "row" as const })),
  ];

  return (
    <div className="plan">
      <div className="plan-head">
        <h3>{plan.goal}</h3>
        <span className="plan-pill" data-state={running ? "run" : plan.open.length ? "rest" : "done"}>{!plan.open.length && <Check size={12} strokeWidth={2.5} aria-hidden />}{pill}</span>
      </div>
      <ul>
        {pile.length > 0 && (
          <li data-kind="pile" data-state="done">
            <Dot />
            <button type="button" aria-expanded={unfolded} onClick={() => unfold(!unfolded)}>{say("planPile", { n: pile.length })}<ChevronRight size={14} aria-hidden /></button>
          </li>
        )}
        {rows.map(({ step, kind }) => <StepRow key={step.key} step={step} kind={kind} state={state} pictures={pictures} />)}
      </ul>
    </div>
  );
}
