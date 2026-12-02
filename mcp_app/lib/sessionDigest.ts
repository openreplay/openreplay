// Turns the session events endpoint's answer into a timeline the model can
// read in one go: one line per thing that happened, m:ss from session start.

export type TimelineKind = "page" | "click" | "input" | "error" | "issue" | "custom";

export type TimelineEntry = { ms: number; kind: TimelineKind; text: string };

const clip = (value: unknown, max = 160): string => {
    const s = String(value ?? "").replace(/\s+/g, " ").trim();
    return s.length > max ? `${s.slice(0, max)}…` : s;
};

export function formatOffset(ms: number): string {
    const total = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = String(total % 60).padStart(2, "0");
    return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

// "2:05", "1:02:05" or milliseconds. Returns null for anything else.
export function parseOffset(value: string | number | undefined): number | null {
    if (value === undefined || value === "") return null;
    if (typeof value === "number") return Number.isFinite(value) && value >= 0 ? value : null;
    const v = value.trim();
    if (/^\d+$/.test(v)) return Number(v);
    const parts = v.split(":").map(Number);
    if (parts.length < 2 || parts.length > 3 || parts.some((p) => !Number.isFinite(p) || p < 0)) return null;
    return parts.reduce((acc, p) => acc * 60 + p, 0) * 1000;
}

const seconds = (ms: unknown) => `${(Number(ms) / 1000).toFixed(1)}s`;

function path(url: unknown): string {
    const raw = String(url ?? "");
    try {
        const u = new URL(raw);
        return u.pathname + u.search;
    } catch {
        return raw;
    }
}

function parseJsonObject(value: unknown): Record<string, any> {
    if (value && typeof value === "object") return value as Record<string, any>;
    if (typeof value !== "string") return {};
    try {
        const parsed = JSON.parse(value);
        return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
        return {};
    }
}

function fromEvent(e: any): { kind: TimelineKind; text: string } | null {
    const type = String(e.type ?? "").toUpperCase();
    const label = e.label ?? e.name ?? "";
    switch (type) {
        case "LOCATION": {
            const load = Number(e.loadTime) > 0 ? ` (load ${seconds(e.loadTime)})` : "";
            return {kind: "page", text: `page ${clip(path(e.url ?? label))}${load}`};
        }
        case "CLICK":
        case "TAP": {
            const hesitated = Number(e.hesitation) > 1000 ? ` (hesitated ${seconds(e.hesitation)})` : "";
            return {kind: "click", text: `click "${clip(label, 80)}"${hesitated}`};
        }
        case "INPUT":
            // The typed value stays out: it can be personal data.
            return {kind: "input", text: `input "${clip(label, 80)}"`};
        case "CLICKRAGE":
        case "TAP_RAGE":
            return {kind: "issue", text: `issue click_rage "${clip(label, 80)}"`};
        case "CUSTOM":
            return {kind: "custom", text: `custom ${clip(label, 80)}`};
        case "CONSOLE":
            return null;
        default:
            return type ? {kind: "custom", text: `${type.toLowerCase()} ${clip(label, 80)}`.trim()} : null;
    }
}

export function buildTimeline(events: any, startTs: number): TimelineEntry[] {
    const out: TimelineEntry[] = [];
    // Timestamps are absolute; a few older payloads carry an offset instead.
    const offset = (item: any): number => {
        const ts = Number(item.timestamp ?? item.time ?? item.startTime ?? 0);
        return ts > 1e11 ? ts - startTs : ts;
    };
    const push = (item: any, entry: { kind: TimelineKind; text: string } | null) => {
        if (entry) out.push({ms: Math.max(0, offset(item)), ...entry});
    };

    for (const e of events?.events ?? []) push(e, fromEvent(e));
    for (const e of events?.errors ?? []) {
        push(e, {kind: "error", text: `error ${clip(e.name || "Error", 60)}: ${clip(e.message, 200)}`});
    }
    // Mobile sessions report crashes where web ones report errors.
    for (const c of events?.crashes ?? []) {
        // The API sends the crash's fields as JSON strings (`properties`, `autoCaptures`), named "CRASH".
        const d = {...c, ...parseJsonObject(c.autoCaptures), ...parseJsonObject(c.properties)};
        const name = [d.name, d.exceptionName, d.type].find((v) => typeof v === "string" && v && v !== "CRASH");
        const reason = d.reason ?? d.message ?? d.exceptionReason ?? d.stacktrace ?? d.stackTrace ?? "";
        push(c, {kind: "error", text: ["error crash", name && clip(name, 60)].filter(Boolean).join(" ") + (reason ? `: ${clip(reason, 200)}` : "")});
    }
    // A rage click arrives both as an event and as an issue; one line is enough.
    const rageEvents = (events?.events ?? []).filter((e: any) => /^(CLICKRAGE|TAP_RAGE)$/i.test(String(e.type)));
    for (const i of events?.issues ?? []) {
        const type = i.type ?? i.issueType ?? "issue";
        if (/^(click|tap)_rage$/.test(type) && rageEvents.some((e: any) => Math.abs(offset(e) - offset(i)) <= 5000)) continue;
        const context = i.contextString ? ` ${clip(i.contextString, 160)}` : "";
        push(i, {kind: "issue", text: `issue ${type}${context}`});
    }
    for (const i of events?.incidents ?? []) push(i, {kind: "issue", text: `issue incident ${clip(i.label, 120)}`});
    for (const e of [...(events?.userEvents ?? []), ...(events?.stackEvents ?? [])]) {
        const source = e.source && e.source !== "openreplay" ? ` (${e.source})` : "";
        push(e, {kind: "custom", text: `custom ${clip(e.name, 80)}${source}`});
    }

    out.sort((a, b) => a.ms - b.ms);

    // Repeats within two seconds read as one action.
    const merged: (TimelineEntry & { count: number })[] = [];
    for (const entry of out) {
        const last = merged[merged.length - 1];
        if (last && last.text === entry.text && entry.ms - last.ms <= 2000) last.count++;
        else merged.push({...entry, count: 1});
    }
    return merged.map(({count, ...entry}) => (count > 1 ? {...entry, text: `${entry.text} ×${count}`} : entry));
}

export const timelineLine = (entry: TimelineEntry) => `${formatOffset(entry.ms)} ${entry.text}`;
