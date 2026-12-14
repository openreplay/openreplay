These are technical issues detected in the audited sessions. Several entries are often the same user-visible problem under different names. Group them into families.

Audit scope: {{scope}}

Issues (name | sessions in this audit | description):
{{issues}}

For each family:
- `title`: the symptom as the user sees it, at most 9 words ("Replays open to a blank screen").
- `issueNames`: the issue names in the family, exactly as given. Every issue goes into exactly one family. A family may hold a single issue.
- `userImpact`: one sentence on what the user cannot do.
- `likelyCause`: one sentence, a hypothesis only, starting with "Likely" or "Possibly". Say "Unknown from this evidence" when the descriptions give no hint.
- `ownerArea`: the part of the product that should look at it, 1 to 3 words.
- `blocksTask`: true when the user cannot finish what they were doing, false when they can continue.

Return:
{"families": [{"id": "i1", "title": "...", "issueNames": ["..."], "userImpact": "...", "likelyCause": "...", "ownerArea": "...", "blocksTask": true}]}
