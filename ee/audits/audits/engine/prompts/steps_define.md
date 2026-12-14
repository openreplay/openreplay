{{names_source}}

Audit scope: {{scope}}

Step names with the number of sessions they appear in (most frequent first, then a sample of rare ones):
{{names}}

Define the canonical steps for this scope: the distinct user actions a product team would recognise.

Rules:
- At most {{max_steps}} steps. Merge spellings, ordinals ("second", "third", "another") and synonyms into one step.
- A step is an action on a feature ("Export a report"), not a session event ("session ends", "idle", "drop off") and not getting something out of the way (closing a banner, popup, cookie notice, tooltip or product tour). Leave those out; they will be mapped to "other".
- `id` is short snake_case. `label` is 2 to 6 words starting with a verb. `means` is one line saying what counts as this step.
- `kind` is "navigation" when the step only takes the person somewhere: going to a page or an area, landing on or viewing a list, opening an item from a list, going back, using the menu, sidebar or breadcrumb. It is "action" when the step does something there: play, filter, search, sort, page through, edit, create, save, share, export. Keep both kinds as separate steps; never merge an action into a navigation step.
- Keep steps that matter to this audit's scope even if they are less frequent.

Return:
{"steps": [{"id": "export_report", "label": "Export a report", "means": "Downloads a report as a file, in any format", "kind": "action"},
           {"id": "back_to_list", "label": "Go back to the list", "means": "Returns to the list from an item with the back button, a breadcrumb or the menu", "kind": "navigation"}]}
