"""Turn an audit's filter group into ClickHouse conditions.

This covers the filters people actually put in segments and audits. It is a
subset of what the Go search service supports (backend/pkg/analytics/charts),
and it is strict on purpose: a filter or operator it does not understand
raises UnsupportedFilter. Silently dropping a filter would audit the wrong
sessions and still produce a confident report.
"""
import re


class UnsupportedFilter(ValueError):
    pass


# filter name (snake_case) -> (sessions column expression, kind)
SESSION_COLUMNS = {
    "user_id": ("ifNull(user_id, '')", "str"),
    "user_anonymous_id": ("ifNull(user_anonymous_id, '')", "str"),
    "user_browser": ("toString(user_browser)", "str"),
    "user_os": ("toString(user_os)", "str"),
    "user_device": ("ifNull(user_device, '')", "str"),
    "user_device_type": ("toString(user_device_type)", "str"),
    "platform": ("toString(platform)", "str"),
    "user_country": ("toString(user_country)", "str"),
    "user_city": ("toString(user_city)", "str"),
    "user_state": ("toString(user_state)", "str"),
    "referrer": ("ifNull(referrer, '')", "str"),
    "utm_source": ("ifNull(utm_source, '')", "str"),
    "utm_medium": ("ifNull(utm_medium, '')", "str"),
    "utm_campaign": ("ifNull(utm_campaign, '')", "str"),
    "rev_id": ("ifNull(rev_id, '')", "str"),
    "duration": ("duration", "num"),
    "issue_type": ("issue_types", "arr"),
    "issue": ("issue_types", "arr"),
}
for _i in range(1, 11):
    SESSION_COLUMNS[f"metadata_{_i}"] = (f"ifNull(metadata_{_i}, '')", "str")

# property inside an event filter -> (events column expression, kind)
EVENT_PROPS = {
    "label": ("toString(`$properties`.label)", "str"),
    "status": ("toInt32OrZero(toString(`$properties`.status))", "num"),
    "url_path": ("`$current_path`", "str"),
    "issue_type": ("toString(issue_type)", "str"),
}
# what a value placed directly on an event filter means
EVENT_VALUE_PROP = {"LOCATION": "url_path", "CLICK": "label", "INPUT": "label"}


def snake(name):
    return re.sub(r"(?<!^)(?=[A-Z])", "_", name).lower()


def _say(values):
    values = [str(v) for v in (values or []) if v not in (None, "")]
    return " or ".join(f'"{v}"' for v in values) if values else "any value"


class Params:
    def __init__(self):
        self.values = {}

    def add(self, value, typ="String"):
        key = f"f{len(self.values)}"
        self.values[key] = value
        return "{%s:%s}" % (key, typ)


# The search API's event operators: "on" is "is" (query.go maps it to =/hasAny), "notOn" is
# "isNot", "onAny" is "isAny".
OPERATOR_ALIASES = {"on": "is", "notOn": "isNot", "onAny": "isAny"}


def _cond(expr, kind, op, values, p, what):
    op = OPERATOR_ALIASES.get(op, op)
    values = [v for v in (values or []) if v not in (None, "")]
    if kind == "arr":
        if op in ("is", "isAny", "contains", "=") and not values:
            return f"notEmpty({expr})"
        if op in ("is", "contains", "="):
            return "(" + " OR ".join(f"has({expr}, {p.add(v)})" for v in values) + ")"
        if op in ("isNot", "notContains", "!="):
            return "(" + " AND ".join(f"NOT has({expr}, {p.add(v)})" for v in values) + ")"
        raise UnsupportedFilter(f"operator '{op}' on {what}")
    if kind == "num":
        ops = {"=": "=", "is": "=", "!=": "!=", "isNot": "!=", ">": ">", "<": "<", ">=": ">=", "<=": "<="}
        if op not in ops or not values:
            raise UnsupportedFilter(f"operator '{op}' with value {values} on {what}")
        try:
            nums = [float(v) for v in values]
        except (TypeError, ValueError):
            raise UnsupportedFilter(f"non-numeric value {values} on {what}") from None
        if what == "duration" and op in ("is", "=") and len(nums) == 2:  # [min, max] in ms
            parts = []
            if nums[0] > 0:
                parts.append(f"{expr} >= {p.add(nums[0], 'Float64')}")
            if nums[1] > 0:
                parts.append(f"{expr} <= {p.add(nums[1], 'Float64')}")
            return "(" + " AND ".join(parts or ["1"]) + ")"
        joiner = " AND " if ops[op] == "!=" else " OR "
        return "(" + joiner.join(f"{expr} {ops[op]} {p.add(n, 'Float64')}" for n in nums) + ")"
    # strings
    if op == "isAny" or (op in ("is", "contains", "startsWith", "endsWith") and not values):
        return f"notEmpty({expr})"
    if op == "isUndefined":
        return f"empty({expr})"
    if not values:
        raise UnsupportedFilter(f"operator '{op}' without a value on {what}")
    forms = {
        "is": ("{e} = {v}", " OR "), "=": ("{e} = {v}", " OR "),
        "isNot": ("{e} != {v}", " AND "), "!=": ("{e} != {v}", " AND "),
        "contains": ("positionCaseInsensitive({e}, {v}) > 0", " OR "),
        "notContains": ("positionCaseInsensitive({e}, {v}) = 0", " AND "),
        "startsWith": ("startsWith({e}, {v})", " OR "),
        "endsWith": ("endsWith({e}, {v})", " OR "),
    }
    if op not in forms:
        raise UnsupportedFilter(f"operator '{op}' on {what}")
    tpl, joiner = forms[op]
    return "(" + joiner.join(tpl.format(e=expr, v=p.add(v)) for v in values) + ")"


REVERSED = {"isNot": "is", "notContains": "contains"}


def _negative(f):
    nested = f.get("filters") or []
    return bool(nested) and all(n.get("operator", "is") in REVERSED for n in nested)


def _event_cond(f, p):
    name = f["name"]
    conds = [f"`$event_name` = {p.add(name)}"]
    direct = [v for v in (f.get("value") or []) if v not in (None, "")]
    if direct:
        prop = EVENT_VALUE_PROP.get(name)
        if not prop:
            raise UnsupportedFilter(f"a value directly on event '{name}'")
        expr, kind = EVENT_PROPS[prop]
        conds.append(_cond(expr, kind, f.get("operator", "is"), direct, p, f"{name}.{prop}"))
    for n in f.get("filters") or []:
        prop = snake(n["name"])
        if prop not in EVENT_PROPS:
            raise UnsupportedFilter(f"property '{n['name']}' on event '{name}'")
        expr, kind = EVENT_PROPS[prop]
        conds.append(_cond(expr, kind, n.get("operator", "is"), n.get("value"), p, f"{name}.{prop}"))
    return "(" + " AND ".join(conds) + ")"


def compile_filter_group(group):
    """Return (session_conds, event_having, event_names, params, description, excluded).

    session_conds: list of conditions on experimental.sessions.
    event_having:  HAVING expression over product_analytics.events grouped by
                   session_id, or None when no event filter is present.
    excluded:      condition on product_analytics.events rows; sessions with such an event are
                   left out (an event filter whose properties are all negative, as the API
                   counts it), or None.
    """
    p = Params()
    session_conds, seq, extra, names, described, excluded = [], [], [], set(), [], []
    for f in (group or {}).get("filters") or []:
        name = f.get("name", "")
        op = f.get("operator", "is")
        if f.get("isEvent") and _negative(f):
            hit = dict(f, filters=[dict(n, operator=REVERSED[n.get("operator", "is")]) for n in f["filters"]])
            excluded.append(_event_cond(hit, p))
            nested = " and ".join(f"{n['name']} {n['operator']} {_say(n.get('value'))}" for n in hit["filters"])
            described.append(f"no {name} event where {nested}")
            continue
        if f.get("isEvent"):
            seq.append(_event_cond(f, p))
            names.add(name)
            nested = " and ".join(f"{n['name']} {n.get('operator', 'is')} {_say(n.get('value'))}" for n in f.get("filters") or [])
            described.append(f"{name} event" + (f" where {nested}" if nested else ""))
            continue
        key = snake(name)
        if key == "url_path":  # a page the session visited
            extra.append("(`$event_name` = 'LOCATION' AND " +
                         _cond("`$current_path`", "str", op, f.get("value"), p, "urlPath") + ")")
            names.add("LOCATION")
        elif key in SESSION_COLUMNS:
            expr, kind = SESSION_COLUMNS[key]
            session_conds.append(_cond(expr, kind, op, f.get("value"), p, key))
        else:
            raise UnsupportedFilter(f"filter '{name}'")
        described.append(f"{'page visited' if key == 'url_path' else name} {op} {_say(f.get('value'))}")

    order = (group or {}).get("eventsOrder") or "then"
    parts = [f"countIf({c}) > 0" for c in extra]
    if seq:
        if order == "or":
            parts.append("(" + " OR ".join(f"countIf({c}) > 0" for c in seq) + ")")
        elif order == "and" or len(seq) == 1:
            parts += [f"countIf({c}) > 0" for c in seq]
        elif order == "then":
            pattern = ".*".join(f"(?{i + 1})" for i in range(len(seq)))
            parts.append(f"sequenceMatch('{pattern}')(toDateTime(created_at), {', '.join(seq)})")
        else:
            raise UnsupportedFilter(f"eventsOrder '{order}'")
    having = " AND ".join(parts) if parts else None
    return session_conds, having, sorted(names), p.values, described, (" AND ".join(excluded) if excluded else None)
