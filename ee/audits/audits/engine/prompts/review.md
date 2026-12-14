Review these user sessions for a UX audit. {{evidence}}

Audit scope: {{scope}}

Sessions:
{{sessions}}

For every session return one object:

- `i`: the session number as given.
- `goal`: what the user was trying to do, 3 to 8 words, phrased as a task ("Invite a teammate", "Find sessions of one user"). Describe the user's intent, not the product area.
- `area`: the product area where most of the session happened, 1 to 3 words.
- `outcome`: "achieved" (the goal was reached), "partial" (reached with visible trouble or only in part), "abandoned" (the user gave up or was blocked), or "unclear" (the evidence does not say).
- `ratings`: a score from 1 (very poor) to 5 (very good) for each dimension below, or null when this session gives no evidence for it. Do not guess: null is better than a default 3.
  - `feedback`: after an action, does the product show what happened (confirmation, progress, a clear error)?
  - `errorRecovery`: when something went wrong, could the user get past it? Null if nothing went wrong.
  - `clarity`: could the user tell what to do next without hesitating, hunting or reading twice?
  - `consistency`: did similar things look and behave the same way, with no surprises?
  - `efficiency`: did the user reach the goal without detours, repetition or going back and forth?
  - `trust`: did the product behave reliably, with correct data and nothing broken?
- `moments`: 0 to 4 notable moments, most important first. Each one:
  - `kind`: "blocker" (stopped the user), "friction" (slowed the user), "confusion" (the user did not know what to do or misread the UI), "workaround" (the user found another way), "slow" (waiting), or "delight" (something that clearly worked well).
  - `what`: what the user experienced, one sentence of at most 22 words, concrete enough that a designer knows which screen and element it is about. Quote on-screen text when the narrative has it.
  - `where`: the feature or page, 1 to 4 words.
  - `at`: the time in the session as mm:ss when the evidence gives it, otherwise null.
  - `severity`: 3 (the task could not be completed), 2 (significant extra effort), 1 (minor). Use 1 for a delight.

Rules:
- Base everything on the evidence. If a session is short or uneventful, return few or no moments.
- A session that only browses, with nothing going wrong, is not friction.
- Do not copy the narrative. Say what it means for the user.

Return an array with one object per session, in the same order:
[{"i": 1, "goal": "...", "area": "...", "outcome": "achieved", "ratings": {"feedback": 4, "errorRecovery": null, "clarity": 3, "consistency": null, "efficiency": 2, "trust": 5}, "moments": [{"kind": "friction", "what": "...", "where": "...", "at": "02:13", "severity": 2}]}]
