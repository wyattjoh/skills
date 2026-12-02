# Workflow skeleton

A starting script for the Workflow branch. Setup has already written `brief.md`, an empty `ledger.md`, and the check runner; pass the pinned values as `args`:

```json
{ "runDir": ".scratch/converge/auth", "baseline": "<sha>", "maxRounds": 5 }
```

The reviewer returns the open blocking findings and the fixer works from the ledger, so state lives on disk and a resumed run picks up where the ledger left off. After the workflow returns, write `summary.md` yourself: it needs `git diff --stat` and the final ledger.

```js
export const meta = {
  name: "converge",
  description: "Review and fix a scope until no blocking findings remain",
  phases: [{ title: "Review" }, { title: "Fix" }],
};

const { runDir, baseline, maxRounds } = args;

const REVIEW = {
  type: "object",
  properties: {
    blocking: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          where: { type: "string" },
          claim: { type: "string" },
        },
        required: ["id", "where", "claim"],
      },
    },
    checksPass: { type: "boolean" },
    stalled: { type: "boolean" },
  },
  required: ["blocking", "checksPass", "stalled"],
};

const FIX = {
  type: "object",
  properties: {
    commit: { type: "string" },
    fixed: { type: "array", items: { type: "string" } },
    disputed: { type: "array", items: { type: "string" } },
  },
  required: ["commit", "fixed", "disputed"],
};

const rounds = [];
let status = "capped";

for (let round = 1; round <= maxRounds; round++) {
  const review = await agent(
    `You are the reviewer for round ${round} of a converge loop. Read ${runDir}/brief.md, then ${runDir}/ledger.md. ` +
      `Review \`git diff ${baseline}...HEAD\`: when the code-review skill is available, call the Skill tool with "code-review" with ${baseline} as the fixed point; otherwise review the Standards and Spec axes plus correctness yourself. ` +
      `Run the check runner. Record every finding in the ledger as the brief describes and rule on each disputed entry. ` +
      `Return the open blocking findings, whether the checks pass, and stalled=true when a finding has reopened twice or a dispute has survived two reviewers.`,
    { label: `review-${round}`, phase: "Review", schema: REVIEW },
  );
  if (!review) {
    status = "error";
    break;
  }
  rounds.push({ round, blocking: review.blocking.map((f) => f.id), checksPass: review.checksPass });
  if (review.stalled) {
    status = "stalled";
    break;
  }
  if (review.blocking.length === 0 && review.checksPass) {
    status = "converged";
    break;
  }
  if (round === maxRounds) break;

  const fix = await agent(
    `You are the fixer for round ${round} of a converge loop. Read ${runDir}/brief.md, then ${runDir}/ledger.md. ` +
      `Fix every open blocking finding (${review.blocking.map((f) => f.id).join(", ")}) at its cause, or mark it disputed with your reasoning. ` +
      `Run the check runner, commit once naming the finding ids, update the ledger, and return the commit SHA with the fixed and disputed ids.`,
    { label: `fix-${round}`, phase: "Fix", schema: FIX },
  );
  rounds[rounds.length - 1].fix = fix;
}

return { status, rounds };
```
