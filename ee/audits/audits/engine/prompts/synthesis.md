Write the conclusions of a UX audit. All measurements are already computed and listed as facts. Your job is to decide what matters, say it plainly and recommend what to do.

Audit: {{audit}}

Facts (id: statement). These are the only numbers you may use:
{{facts}}

Problem themes found by reviewing sessions (id, title, size, description, example moments):
{{themes}}

Strengths:
{{strengths}}

Issue families (id, title, size, impact, likely cause):
{{families}}

Funnels (id, steps with sessions reaching each):
{{funnels}}

Jobs users came to do (label, size, outcomes):
{{jobs}}

Write:

- `headline`: one or two sentences, at most 40 words. The single most important thing a product lead should know, with its number.
- `summary`: 2 or 3 sentences that add context: how the scope compares with the rest of the product, what changed during the period, how sure we are.
- `findings`: 4 to 7 items, most important first. Each one:
  - `severity`: "critical" (blocks users from completing the task), "major" (significant friction), "minor" (recoverable with effort). Base it on what happens to the user and how many are affected, not on how technical it sounds.
  - `title`: at most 12 words, a statement, not a topic.
  - `detail`: 2 or 3 sentences: what happens, how many it affects, what it costs the user.
  - `refs`: ids of the themes, issue families or funnels the finding rests on (for example ["t2", "i1", "f1"]). Every finding needs at least one ref or one fact.
  - `facts`: ids of the facts it uses.
- `wins`: 0 to 3 things that work well and should be protected, same shape as findings but without severity.
- `scorecardNotes`: one short sentence per scorecard dimension (feedback, errorRecovery, clarity, consistency, efficiency, trust) explaining its score from the themes. Use "Not enough evidence in these sessions." when the facts say the dimension was not rated.
- `recommendations`: 3 to 6 actions, in the order you would do them. Each one:
  - `title`: an action starting with a verb, at most 12 words.
  - `why`: one sentence linking it to the findings.
  - `expected`: one sentence on what should improve and which fact would show it. Do not promise a number.
  - `effort`: "S" (a copy or config change), "M" (one feature area), "L" (cross-team or architectural). This is a rough guess from the outside.
  - `findings`: the positions (starting at 1) of the findings it addresses.
  - `ticket`: {"title": a ticket title, "body": 3 to 5 lines: the problem, the evidence, what done looks like}.
- `journeyNote`: one sentence on what the main funnel shows.
- `journeyCallout`: one short sentence naming the biggest loss in the main funnel. Use "" unless the funnel is a real flow in which each step is needed to finish the job (a setup wizard, a checkout). In a settings or browsing area a session that does not go on to the next step is not a loss, so say nothing.
- `questions`: 2 to 4 things this evidence cannot answer and how to find out.

Rules:
- Use only numbers that appear in the facts, themes, families, funnels or jobs above, written the same way. Do not add, average or round them into new numbers. When you lack a number, say it in words.
- Sizes marked "est." are estimates from a sample. Say "about" or "an estimated", and prefer "x of y sessions reviewed" for small counts.
- Do not present a correlation as a cause. "Sessions with this problem were abandoned more often" is fine. "This problem causes abandonment" is not, unless the evidence shows the user stopping at that moment.
- A difference smaller than its margin is not a change. Say "no clear change".
- Ids (f3, t2, i1) go only in the `refs` and `facts` arrays. Never write an id in a sentence; the reader does not have the list.
- When there is no funnel, `journeyNote` says in one sentence how people move through this area, from the common steps and the back-and-forth facts.
- Short sentences. No filler, no marketing words. Name the screen, the control and the message the user sees.

Return:
{"headline": "...", "summary": "...", "findings": [{"severity": "major", "title": "...", "detail": "...", "refs": ["t1"], "facts": ["f4"]}], "wins": [{"title": "...", "detail": "...", "refs": [], "facts": []}], "scorecardNotes": {"feedback": "...", "errorRecovery": "...", "clarity": "...", "consistency": "...", "efficiency": "...", "trust": "..."}, "recommendations": [{"title": "...", "why": "...", "expected": "...", "effort": "S", "findings": [1], "ticket": {"title": "...", "body": "..."}}], "journeyNote": "...", "journeyCallout": "...", "questions": ["..."]}
