Map each raw step name to one canonical step id.

Canonical steps:
{{steps}}

Raw step names, numbered:
{{names}}

Rules:
- Use "other" when the name is not a user action on a feature (idle, session end, drop off, closing a banner, popup or tour) or fits none of the steps.
- Pick the closest step by meaning, not by shared words.

Return one object with a key for every number from 1 to {{count}} and the step id as its value:
{"1": "open_replay", "2": "other", "3": "filter_sessions"}
