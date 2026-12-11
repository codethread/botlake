import { configureAgents, roster } from "@botlake/extension-ct-config";

// Lint cannot see the defects this skill lists, so the reviewer must have it before reading a diff.
const loadEffectSkill =
  "Before you read a diff, load this repository's `effect` skill, then apply its review checks to the Effect code you review.";

export default configureAgents({
  reviewer: roster.aliases.reviewer.map((candidate) => ({
    ...candidate,
    systemPrompt: [candidate.systemPrompt, loadEffectSkill].join("\n"),
  })),
});
