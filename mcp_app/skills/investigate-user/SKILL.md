---
name: investigate-user
description: Build a picture of one OpenReplay user, what they did recently and what went wrong for them. Use when the user names a person, email or user id and asks what they did, why they complained, or whether they hit a bug.
---

# Investigate a user

## Steps

1. **Profile and activity**: `fetch_users` with `userId` (the id or email as tracked). It returns the profile and their latest events. If the id is not exact, search first with `query` and pick the match.
2. **Their sessions**: `view_recent_sessions` with `filters: [{ "name": "userId", "value": ["<id>"] }]` and a wide `period` (`"30d"`): the default is only the last 24 hours. `total` tells you how many there are in all.
3. **Pick what to read**: sessions with `errorsCount > 0` or non-empty `issueTypes` first, then the most recent, then the longest.
4. **Read those** with `get_session_details` (see the `investigate-session` skill). Two or three sessions are usually enough.
5. **Answer**: who they are (plan and other metadata, location, device), what they were trying to do across sessions, each problem with its session and time, and one session to watch first.

## Variations

- "Did X hit the checkout bug?": add an event filter to step 2, e.g. `{ "name": "LOCATION", "properties": [{ "name": "urlPath", "value": ["/checkout"], "operator": "contains" }] }`.
- "What has X been doing today?": `fetch_events` with `userId` and `period: "today"` is quicker than reading sessions.
- No sessions found: say so, with the range you searched. Check the id with `fetch_users` `query` before concluding the user does not exist; anonymous visitors have no `userId`.

## Privacy

Report what the tools return. Input values are not included in session timelines, and should not be reconstructed.
