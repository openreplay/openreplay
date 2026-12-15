File each session under the journey it pursued.

Journeys:
{{journeys}}

Sessions, numbered (summary | start of the longer description):
{{sessions}}

Rules:
- Pick the journey whose goal the person pursued, whether or not they finished it. A session that pursued two, take the one it spent most of its time on.
- Use "other" when the session pursued none of them, or no goal at all (idle, a page left open, an empty screen and nothing else).

Return one object with a key for every number from 1 to {{count}} and the journey id as its value:
{"1": "watch_user_session", "2": "other", "3": "set_up_tracker"}
