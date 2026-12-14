Propose the funnels for a UX audit.

Audit scope: {{scope}}

Canonical steps with the share of sessions that contain them:
{{steps}}

Most common direct transitions (from -> to, sessions):
{{transitions}}

What users were trying to do in the reviewed sessions (goal, sessions):
{{goals}}

Pick the one or two paths that matter most for this scope: the route a user takes to get the main job of this scope done. A funnel is an ordered list of 3 to 6 step ids. Each step must be one that users normally do after the previous one. Start with a step most sessions in the scope contain, and end with the step that means the job is done.

A funnel only makes sense for a real flow, where each step is needed before the next (a setup wizard, a checkout, create then configure then save). Many scopes are not flows: a settings area or a list people browse has no order. For such a scope return no funnel. A funnel about a different part of the product than the audit's scope is worse than none.

Rules:
- Use only step ids from the list.
- Do not put two alternative steps in sequence (for example two different filters). Choose the main one.
- Do not end a funnel with leaving the area ("Return to sessions list", "Go back"). The last step is the action that completes the job.
- `name` is a short noun phrase. `why` is one plain sentence for a product team; do not write step ids in it.

Return {"funnels": []} when the scope has no real flow. Otherwise:

{"funnels": [{"name": "Find and watch a session", "steps": ["view_sessions_list", "filter_sessions", "open_replay"], "why": "..."}]}
