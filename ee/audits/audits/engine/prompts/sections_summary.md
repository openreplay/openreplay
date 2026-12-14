Write the summary of an analytics report, its executive summary page, and the one-sentence insights shown before some of its slides. Every number is already measured and listed below. Your job is to decide what matters most, say it plainly and recommend what to do.

Report: {{audit}}

Facts (id: statement). Exact counts over all sessions in this report. These and the lists below are the only numbers you may use:
{{facts}}

Journeys people take, estimated from the sessions analysed (name | share of visits and users | how it ended, by person | share of each group's visits):
{{journeys}}

Common actions, estimated from the sessions analysed (action | share of sessions):
{{actions}}

Frustrations the report lists (position | name | impact | what happens):
{{frustrations}}

Most impactful issues the report lists (position | name | impact | what happens):
{{issues}}

Write:

- `headline`: one or two sentences, at most 40 words. The single most important thing a product lead should know about this period, with its number.
- `summary`: 2 or 3 sentences that add context: what changed against the earlier period, where the problems concentrate, and how sure we are.
- `findings`: 3 to 6 items, most important first. Each one:
  - `severity`: "critical" (blocks users from completing what they came to do), "major" (significant friction or a large, growing failure), "minor" (recoverable, or small). Base it on what happens to users and how many are affected, not on how technical it sounds.
  - `title`: at most 12 words, a statement, not a topic.
  - `detail`: 2 or 3 sentences: what happens, how many it affects, what it costs users.
  - `facts`: ids of the facts it uses ([] when it rests on the journeys, actions or lists only).
- `points`: 4 to 6 items for the executive summary page, most important first, good news included. Each is one figure and what it means:
  - `figure`: the number the reader sees first, copied exactly as the evidence writes it ("49.2%", "1,932", "5.8 s"). Put "+" or "-" in front only for a change ("+16.6%").
  - `tone`: "good" when the figure is good news for the product, "bad" when it shows a problem, "neutral" otherwise.
  - `lead`: at most 8 words, shown in bold right after the figure: a statement that reads on from it ("of sessions hit a failed request.") or on its own ("Sessions rose to 1,932").
  - `text`: one sentence, at most 25 words, with the detail behind the figure: where, which request or page, against what.
- `insights`: one object for each key below, and no other keys:
{{insight_keys}}
  Each one:
  - `text`: one sentence, at most 25 words: the single thing the reader should take from that slide, with its key number. It is shown large, alone on a slide.
  - `em`: 1 to 3 short phrases copied exactly from `text` to highlight: its key numbers or a few key words.
  - `basis`: one sentence for the footnote: the figures behind the insight, written as the evidence writes them.
- `highlights`: an object with "frustrations" and "issues" (only those listed above). For a list where two or more rows clearly share one problem (for example several are replays that fail to load), give `rows` (their positions) and `says` (at most 8 words that complete "these rows ...", for example "stop a replay from loading"). Leave a list out when no group stands out.
- `recommendations`: 2 to 5 actions (never more than 5: they share one slide), in the order you would do them. Include the small, cheap fixes the evidence supports, not only the big ones. Each one:
  - `title`: an action starting with a verb, at most 12 words.
  - `do`: one or two sentences saying concretely what to change and where (the page, control, request or message), so a team can pick it up. Do not describe the expected outcome.
  - `why`: one sentence linking it to the findings.
  - `effort`: "S" (a copy or config change), "M" (one feature area), "L" (cross-team or architectural). A rough guess from the outside.
  - `findings`: the positions (starting at 1) of the findings it addresses.
- `questions`: 0 to 3 things this report cannot answer and how to find out.

Rules:
- Use only numbers that appear in the facts or the lists above, written the same way. Do not add, subtract, average or round them into new numbers. When you lack a number, say it in words.
- Rates change in percentage points ("up 6.3 points"); counts, averages and times change in percent. Quote a change exactly as a fact states it.
- Frustrations and issues were found by analysing a share of the sessions. Their impact is a level (Low, Medium or High) from the share of the analysed sessions where each was seen: quote the level, or "seen in X% of the sessions analysed", never a share of all sessions. Call an issue critical only when it is marked critical above.
- Facts are exact counts over every session in this report. Journeys and actions are estimates from the sessions analysed: say "about" or "an estimated" when you quote one.
- Write "in this report", never "in scope".
- A totals change on a period with missing days is not a real change in traffic; say so if you mention it.
- Do not present a correlation as a cause. "Sessions with this error were abandoned more often" is fine; "this error causes abandonment" is not, unless the evidence shows users stopping at that moment.
- A part marked "(not part of this report)" was not chosen: do not mention it or what it would have shown.
- Ids (f3) go only in the `facts` arrays. Never write an id in a sentence; the reader does not see the list.
- Never name the tools, services or models behind the data (no "Melonade", "AI", "model", "vision"); say "sessions analysed" when you need to.
- Short sentences. No filler, no marketing words. Name the page, the control, the request or the error the reader can look up.

Return:
{"headline": "...", "summary": "...", "findings": [{"severity": "major", "title": "...", "detail": "...", "facts": ["f4"]}], "points": [{"figure": "49.2%", "tone": "bad", "lead": "...", "text": "..."}], "insights": {"summary": {"text": "...", "em": ["..."], "basis": "..."}}, "highlights": {"issues": {"rows": [1, 2], "says": "..."}}, "recommendations": [{"title": "...", "do": "...", "why": "...", "effort": "M", "findings": [1]}], "questions": ["..."]}
