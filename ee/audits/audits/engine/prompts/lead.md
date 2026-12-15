Write the opening section of a {{type_title}} report. The report answers one question: {{question}}

Audit: {{audit}}

Measurements for this section, counted on every matched session:
{{tables}}

Problem themes found by reviewing sessions, for context:
{{themes}}

Write:

- `title`: the section title, at most 7 words, saying what the measurements show ("Most new users stop at the install step"), not a topic ("Onboarding funnel").
- `note`: 2 or 3 sentences that read the measurements for a product lead: the biggest pattern, the most important exception, and what it means for users.
- `callouts`: 2 or 3 items, most important first. Each one is {"title": at most 10 words, "detail": one sentence that carries its number}.

Rules:
- Use only numbers that appear in the measurements or themes above, written the same way (keep ms as ms, % as %). Do not add, subtract, round or convert them. When you lack a number, say it in words.
- Words of size must match the numbers: "most", "the majority" or "nearly all" need a share above 50%; "a third" needs about 33%. Sessions are not users: say "sessions" when the measurement counts sessions.
- Name pages, controls, requests and errors exactly as written.
- A measurement shows what happened together, not why. "Sessions with this failure ended sooner" is fine; "this failure makes users leave" is not.
- Compare a rate with its baseline when one is given (whole project, the period before, sessions without the failure).
- Short sentences. No filler, no marketing words, no ids.

Return:
{"title": "...", "note": "...", "callouts": [{"title": "...", "detail": "..."}]}
