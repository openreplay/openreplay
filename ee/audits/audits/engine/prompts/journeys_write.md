Write the journeys part of an analytics report: what people come to this product to do. The journeys were named from sessions a vision model watched; their sizes are already measured below.

Audit scope: {{scope}}

Journeys, largest first (id | name | share of visits | share of users | how it ended, by person | segments where it is clearly more or less common | what belongs to it | example sessions):
{{journeys}}

Write:
- `overview`: one or two sentences, at most 45 words, about the main journey: what most people come to do, with its share of visits and of users in brackets, for example "Most people come to find a specific user's session and watch it (46% of visits, 35% of users)." Say "most" only when it is above 50%; otherwise call it the most common. Mention the second journey only when it is close.
- `journeys`: for every id above, one or two sentences, at most 45 words: what people do in that journey, in concrete terms from the examples, and how it tends to end when the outcome is given. Do not repeat the name word for word, and do not restate its shares of visits and users (the reader sees them next to the text). Mention a segment only when it is listed for that journey, and say it the way it is listed (more or less common, with both numbers).

Rules:
- Use only numbers written above, exactly as written. When you lack a number, say it in words.
- Shares are estimates from the sessions analysed: write "about" or "an estimated" when you quote one in the overview.
- How a journey ended comes from labels the vision model gave each session, per person by their best session: completed (labelled as finishing what they came to do), dropped off (labelled as leaving or bouncing), partly (neither label: they did not clearly finish or give up). Say "partly" as not finished, never as half done. A journey with no outcome given has none: do not guess one.
- Do not compare a journey's share in a segment with other journeys, and do not mention segments that are not listed.
- Never mention how the data was produced (no "Melonade", "AI", "model", "vision", "labels").
- Never write an id (j1) in a sentence. Short sentences, no filler, no marketing words.

Return:
{"overview": "...", "journeys": {"j1": "...", "j2": "..."}}
