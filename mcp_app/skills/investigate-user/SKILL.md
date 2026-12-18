---
name: investigate-user
description: Build a picture of one OpenReplay user - who they are, what they did recently and what went wrong for them. Use when the user names a customer, email or user id and asks what they did, why they complained, whether they hit a bug, or for support-ticket context.
---

# Investigate a user

## Steps

1. **Profile and activity.**
   ```json
   get_user { "userId": "jane@acme.com" }
   ```
   Returns the profile (metadata such as plan or company, first and last seen, location) and their activity over the last 30 days, newest first; `page` reads older activity. If the id may not be exact, search first: `list_users { "query": "jane" }`, then pick the match.
2. **Their sessions.**
   ```json
   view_recent_sessions { "period": "30d", "limit": 20, "filters": [{ "name": "userId", "value": ["jane@acme.com"] }] }
   ```
   The default range is 24 hours: always widen it. `total` says how many there are in all.
3. **Pick what to read.** Sessions with `errorsCount > 0` or non-empty `issueTypes` first, then the most recent, then the longest.
4. **Read them** with `get_session_details` (see the `session-replay` skill). Two or three are usually enough.
5. **Answer**: who they are (plan and other metadata, location, device), what they were trying to do across sessions, each problem with its session and time, and one session to watch first, opened with `view_session_replay` at the problem.

## Variations

| Ask | Change |
|---|---|
| "Did Jane hit the checkout bug?" | add `{ "name": "LOCATION", "value": ["/checkout"], "operator": "startsWith" }` to step 2, then look for errors or `bad_request` in those sessions |
| "What did Jane do today?" | `get_user { "userId": "jane@acme.com", "period": "today" }`: quicker than reading sessions |
| "Did Jane ever buy?" | `list_events { "period": "90d", "filters": [{ "name": "$user_id", "value": ["jane@acme.com"] }, { "name": "purchase_completed" }] }` (event-scope names: `$user_id`, not `userId`) |
| "Support ticket from Jane, sent at 14:20" | step 2 with `startDate`/`endDate` for that day, then the session that covers 14:20 |
| "Everyone at Acme" | a metadata filter instead of `userId`: `{ "name": "<company key>", "value": ["Acme"] }`, or `userId` with `"operator": "endsWith"` and `"@acme.com"` |
| "Is this user affected by a known issue?" | `list_smart_issues`, then `get_smart_issue` with `sessionQuery` set to the user's id or email |
| "Their backend errors" | `view_logs` with `attributes: [{ "key": "user.id", "values": ["jane@acme.com"] }]` if the services log a user id (see the `debug-errors` skill) |

## No sessions found

Say so, with the range you searched. Before concluding the user does not exist, check the id with `list_users` `query` and try a 90-day range. Visitors who never logged in have no `userId`; they can only be found by what they did.

## Privacy

Report what the tools return. Input values are not in session timelines and should not be reconstructed. Don't paste a user's full metadata unless it was asked for.
