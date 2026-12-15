A vision model watched sessions of this product and summarised each one in a line. Name the journeys people take: the distinct things they come to the product to do.

Audit scope: {{scope}}

Session summaries (repeated ones first, with their count; then a sample of the rest):
{{summaries}}

Rules:
- 2 to {{max_journeys}} journeys, the ones that cover most sessions. A journey is a goal a person pursues ("Find a specific user's session and watch it"), not a page ("Sessions list") and not a behaviour ("Idle", "Drops off", "Hesitates"). How a session ended is counted separately: do not make "drops off" or "completes" a journey.
- Merge summaries that pursue the same goal in different words, on different pages or with different filters. Keep goals apart when a product team would own or improve them separately (watching replays against setting up the tracker).
- Sessions with no recognisable goal (idle, a page left open) will be filed as "other"; do not make a journey for them.
- `id`: short snake_case. `name`: what people come to do, 4 to 10 words, starting with a verb, in the product's own terms. `means`: one line saying which sessions belong to it.

Return:
{"journeys": [{"id": "watch_user_session", "name": "Find a specific user's session and watch it", "means": "Searches or filters the sessions list for one user, then plays a replay"}]}
