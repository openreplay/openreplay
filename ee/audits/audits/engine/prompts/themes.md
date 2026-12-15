Group the notable moments from reviewed user sessions into themes for a UX audit, and group the users' goals into jobs.

Audit scope: {{scope}}

Moments (id | kind | severity | where | what):
{{moments}}

Goals (session number | goal | outcome):
{{goals}}

Part 1, themes. A theme is one underlying problem (or one strength) that a product team could act on as a single piece of work.

- Group moments that share a cause, not just a page. "The invite form rejects existing users without saying why" is a theme. "Problems in team settings" is not.
- At most {{max_problems}} problem themes and {{max_strengths}} strength themes. A theme needs at least 2 moments from different sessions, unless a single moment has severity 3.
- Leave a moment out if it fits no theme. Do not force it.
- `title`: at most 9 words, states the problem as the user meets it. No product jargon the user would not see.
- `description`: 1 or 2 sentences on what happens and why it hurts.
- `area`: the feature or page, 1 to 4 words.
- `kind`: "problem" or "strength" (strengths are built from "delight" moments).
- `momentIds`: the ids of the moments in the theme.

Part 2, jobs. Group the goals into at most {{max_jobs}} jobs to be done. A job is a task users come to this part of the product for.

- `label`: 2 to 6 words, a task ("Manage team members").
- `sessions`: the session numbers whose goal belongs to the job. Every session goes into exactly one job; use a job labelled "Other" for the rest.

Return:
{"themes": [{"id": "t1", "kind": "problem", "title": "...", "description": "...", "area": "...", "momentIds": ["s3.m1", "s9.m2"]}], "jobs": [{"id": "j1", "label": "...", "sessions": [1, 4, 9]}]}
