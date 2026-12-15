"""The sessions a report covers, as SQL.

Full traffic is the project and the time window; a filtered audit (a saved segment, or the audit's
own filters) adds the conditions `filters.py` compiles; a segments audit reads the sessions in any of
its segments (UnionScope). Every collector reads through these
subqueries, so the counting happens in ClickHouse and no session ids are inlined into SQL.

`experimental.sessions` repeats rows for one session, so the per-session subquery groups by
session_id; a plain count over the table overstates traffic.
"""
import re

from ..filters import UnsupportedFilter, compile_filter_group

DAY = 86400
HOUR = 3600
HOURLY_BELOW = 2 * DAY  # a window shorter than this is read by the hour, a longer one by the day


def unit_of(w):
    """The bucket of a window's series: "hour" below two days, else "day"."""
    return "hour" if w[1] - w[0] < HOURLY_BELOW else "day"


# Per-session columns a collector can ask for (experimental.sessions, one row per session).
COLUMNS = {
    "day": "toDate(min(datetime))",
    "start": "min(datetime)",
    # The hour of the window the session started in, counted from the window's start (not the clock),
    # so the last 24 hours are 24 buckets of whole hours; {w0} is filled in by Scope.sessions.
    "hour": "toDateTime({w0} + 3600 * intDiv(toUnixTimestamp(min(datetime)) - {w0}, 3600))",
    "dur": "max(duration)",  # ms
    "pages": "max(pages_count)",
    "uid": "any(ifNull(user_id, ''))",
    "country": "any(toString(user_country))",
    "dtype": "any(toString(user_device_type))",
    "browser": "any(toString(user_browser))",
    "device": "any(ifNull(user_device, ''))",
    "ref": "any(ifNull(referrer, ''))",
    "it": "argMax(issue_types, _timestamp)",
    # A person for the feature audit and retention: the user ID the app set, else the browser (the
    # tracker's device id), so projects that never identify users still count people, not sessions.
    "person": "if(max(ifNull(user_id, '')) != '', max(ifNull(user_id, '')), toString(any(user_uuid)))",
}
NO_PERSON_VALUES = ("", "00000000-0000-0000-0000-000000000000")
NO_PERSON = "(" + ", ".join(f"'{v}'" for v in NO_PERSON_VALUES) + ")"
for _i in range(1, 11):
    COLUMNS[f"m{_i}"] = f"any(ifNull(metadata_{_i}, ''))"

_PARAM = re.compile(r"\{(f\d+):")


class Scope:
    """`prefix` renames the filter's query parameters, so two scopes (the audit and a segment)
    can be bound in one query without their {f0:String} placeholders colliding."""

    def __init__(self, pid, filter_group=None, prefix=""):
        self.pid = int(pid)
        conds, having, names, params, described, excluded = compile_filter_group(filter_group or {"filters": []})
        if prefix:
            conds = [_PARAM.sub(lambda m: "{" + prefix + m.group(1) + ":", c) for c in conds]
            having = _PARAM.sub(lambda m: "{" + prefix + m.group(1) + ":", having) if having else having
            excluded = _PARAM.sub(lambda m: "{" + prefix + m.group(1) + ":", excluded) if excluded else excluded
            params = {prefix + k: v for k, v in params.items()}
        # event names come from the filter (user input), so they are bound, never inlined
        self.names = {f"{prefix}n{i}": n for i, n in enumerate(names)}
        self.conds, self.having, self.described, self.excluded = conds, having, described, excluded
        self.params = {**params, **self.names}
        self.filtered = bool(conds or having or excluded)

    def _where(self, w):
        out = [f"project_id = {self.pid}", f"datetime >= toDateTime({int(w[0])})",
               f"datetime < toDateTime({int(w[1])})"] + self.conds
        if self.excluded:
            out.append(f"""session_id NOT IN (
            SELECT session_id FROM product_analytics.events
            WHERE project_id = {self.pid} AND created_at >= toDateTime({int(w[0])})
              AND created_at < toDateTime({int(w[1])}) + INTERVAL 1 DAY AND {self.excluded})""")
        return " AND ".join(out)

    def _having(self, w):
        if not self.having:
            return ""
        names = ", ".join("{%s:String}" % k for k in self.names)
        return f"""HAVING session_id IN (
            SELECT session_id FROM product_analytics.events
            WHERE project_id = {self.pid} AND created_at >= toDateTime({int(w[0])})
              AND created_at < toDateTime({int(w[1])}) + INTERVAL 1 DAY AND `$event_name` IN ({names})
            GROUP BY session_id HAVING {self.having})"""

    def sessions(self, w, cols):
        """One row per session in scope with the asked COLUMNS (plus session_id)."""
        sel = "".join(f", {COLUMNS[c].replace('{w0}', str(int(w[0])))} AS {c}" for c in cols)
        return (f"SELECT session_id{sel} FROM experimental.sessions WHERE {self._where(w)} "
                f"GROUP BY session_id {self._having(w)}")

    def ids(self, w):
        """Session ids in scope, for `session_id IN (...)` on the events table."""
        if not self.having:
            return f"SELECT session_id FROM experimental.sessions WHERE {self._where(w)}"
        return f"SELECT session_id FROM experimental.sessions WHERE {self._where(w)} GROUP BY session_id {self._having(w)}"

    def events(self, w, names=None):
        """WHERE clause for product_analytics.events of the sessions in scope. `names` are the
        engine's own event names (constants), so they are inlined. Events of a session can run past
        the window's end (a session that crosses midnight), hence the extra day."""
        where = (f"project_id = {self.pid} AND created_at >= toDateTime({int(w[0])}) "
                 f"AND created_at < toDateTime({int(w[1])}) + INTERVAL 1 DAY")
        if names:
            where += " AND `$event_name` IN (" + ", ".join(f"'{n}'" for n in names) + ")"
        return f"{where} AND session_id IN ({self.ids(w)})"


class UnionScope(Scope):
    """The sessions in any of an audit's segments (segments mode, 1-3 frozen on the audit as
    {id, name, filter}). One segment is that segment's scope; several are OR'ed session-id
    subqueries, so a session in two of them counts once. A segment with no rules is every session.
    A segment whose filter the engine cannot compile fails the report: reading fewer segments than
    the audit names would misstate what it covers."""

    def __init__(self, pid, segments, prefix="u"):
        if not segments:
            raise ValueError("a union scope needs at least one segment")
        self.parts = []
        for i, s in enumerate(segments):
            f = s.get("filter") or {}
            try:
                self.parts.append(Scope(pid, {"filters": f.get("filters") or [], "eventsOrder": f.get("eventsOrder") or "then"},
                                        prefix=f"{prefix}{i}_"))
            except UnsupportedFilter as e:
                raise UnsupportedFilter(f"segment \"{s.get('name') or s.get('id') or i + 1}\": {e}") from e
        self.segment_names = [s.get("name") or "" for s in segments]
        one = self.parts[0] if len(self.parts) == 1 else None
        self.pid = int(pid)
        self.conds = list(one.conds) if one else []
        self.having = one.having if one else ""
        self.excluded = one.excluded if one else None
        self.names = dict(one.names) if one else {}
        self.params = {k: v for p in self.parts for k, v in p.params.items()}
        self.everyone = any(not p.filtered for p in self.parts)
        self.filtered = not self.everyone
        self.described = [f"in {'any of the segments ' if len(segments) > 1 else 'the segment '}"
                          + ", ".join(f"\"{n}\"" for n in self.segment_names)]

    def _where(self, w):
        base = super()._where(w)
        if len(self.parts) == 1 or self.everyone:
            return base
        return base + " AND (" + " OR ".join(f"session_id IN ({p.ids(w)})" for p in self.parts) + ")"
