export const EMPTY_PRIOR_WORK = "none found (searched: <terms>)";
export const UNDO_FORMS = ["revert <sha or PR>", "no earlier change caused this (searched: <terms>)", 'new code: "<user\'s words>" (<date>)'];

export const CARD_RULES_TEXT = [
  `Every card is checked before launch, including reviews and votes. Fill ## Already built with a prior-work search or \`${EMPTY_PRIOR_WORK}\`.`,
  `If Purpose says fix, bug, broke, regression or a variant, fill ## Undo first with \`${UNDO_FORMS[0]}\`, \`${UNDO_FORMS[1]}\` or \`${UNDO_FORMS[2]}\`.`,
  'Skip Undo first when Purpose opens with "Read-only review" (or a read-only audit, gate, vote, triage, take, check, critique, consult, opinion or talk), or the title after its first | says read-only. Review-only and spaces work too.',
].join("\n");
