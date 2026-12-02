import {state} from "./state.js";

// A non-2xx answer from the OpenReplay API. `detail` is the API's own message
// (`errors[0]`, what the frontend shows), else the raw body.
export class ApiError extends Error {
    constructor(
        public status: number,
        public endpoint: string,
        public detail: string,
    ) {
        super(`API request failed: ${status}${detail ? ` - ${detail}` : ""}`);
        this.name = "ApiError";
    }
}

// The request can't be made at all: no token.
export class NotAuthenticatedError extends Error {
    constructor() {
        super("AUTH_ERROR: Not authenticated");
        this.name = "NotAuthenticatedError";
    }
}

// The endpoint isn't served by this instance (older version, or a feature it doesn't have).
export class EndpointMissingError extends Error {
    constructor(public endpoint: string, message: string) {
        super(message);
        this.name = "EndpointMissingError";
    }
}

// A problem with what the caller asked for; `nextStep` tells the model how to fix the call.
export class UsageError extends Error {
    constructor(message: string, public nextStep?: string, public code = "invalid_request") {
        super(message);
        this.name = "UsageError";
    }
}

export type ErrorInfo = {
    type: "error";
    code: string;
    error: string;
    nextStep?: string;
    isAuthError: boolean;
};

const LOGIN_STEPS =
    "Call login_browser, give the user the link it returns, then call complete_login (it waits for their approval).";

export function apiErrorDetail(body: string): string {
    try {
        const parsed = JSON.parse(body);
        const first = parsed?.errors?.[0] ?? parsed?.error ?? parsed?.message ?? parsed?.detail;
        if (typeof first === "string") return first;
    } catch {
        // not JSON
    }
    return body.trim().slice(0, 300);
}

function describeApiError(err: ApiError): ErrorInfo {
    const {status, endpoint, detail} = err;
    const said = detail ? `: ${detail}` : "";
    const sessionId = /\/sessions\/([^/]+)\/(replay|events)/.exec(endpoint)?.[1];

    if (status === 401) {
        return {
            type: "error", code: "login_expired", isAuthError: true,
            error: `The OpenReplay login for ${state.appUrl} expired or was revoked.`,
            nextStep: LOGIN_STEPS,
        };
    }
    if (status === 403) {
        // The frontend drops its token on any 403, so the backend uses it for a dead token too.
        return {
            type: "error", code: "forbidden", isAuthError: true,
            error: `OpenReplay refused the request (403)${said}. The login expired, or this account has no access to that project or feature.`,
            nextStep: `${LOGIN_STEPS} If it is refused again after a fresh login, the account lacks the permission: say so instead of retrying.`,
        };
    }
    if (status === 404) {
        if (sessionId) {
            return {
                type: "error", code: "session_not_found", isAuthError: false,
                error: `Session ${sessionId} was not found in this project. It may belong to another project, be past the retention period, or still be recording.`,
                nextStep: "Check the sessionId against the session list it came from and pass that list's project.",
            };
        }
        return {
            type: "error", code: "not_found", isAuthError: false,
            error: `OpenReplay has nothing at ${endpoint}${said}.`,
            nextStep: "Check the ids in the call; list_projects shows valid projects.",
        };
    }
    if (status === 400 || status === 422) {
        return {
            type: "error", code: "bad_request", isAuthError: false,
            error: `OpenReplay rejected the query${said || " (no reason given)"}.`,
            nextStep: "Fix the arguments and retry. Filter and property names must come from get_available_filters.",
        };
    }
    if (status === 402) {
        return {
            type: "error", code: "plan_limit", isAuthError: false,
            error: `This needs a plan or license the account doesn't have${said}.`,
        };
    }
    if (status === 429) {
        return {
            type: "error", code: "rate_limited", isAuthError: false,
            error: "OpenReplay is rate-limiting requests.",
            nextStep: "Wait a few seconds, then retry once.",
        };
    }
    if (status === 408 || status === 504) {
        return {
            type: "error", code: "timeout", isAuthError: false,
            error: `OpenReplay timed out on this query (${status}).`,
            nextStep: "Retry with a shorter date range or fewer filters.",
        };
    }
    if (status >= 500) {
        return {
            type: "error", code: "server_error", isAuthError: false,
            error: `OpenReplay had a server error (${status})${said}.`,
            nextStep: "Retry once. If it fails again it's a problem on the instance, not with the query: tell the user.",
        };
    }
    return {type: "error", code: "api_error", isAuthError: false, error: `OpenReplay answered ${status}${said}.`};
}

// One place that turns anything a tool can throw into what the model (and the
// widget) should read: what went wrong, and what to do about it.
export function describeError(err: unknown): ErrorInfo {
    if (err instanceof ApiError) return describeApiError(err);
    if (err instanceof UsageError) {
        return {type: "error", code: err.code, error: err.message, nextStep: err.nextStep, isAuthError: false};
    }
    if (err instanceof EndpointMissingError) {
        return {
            type: "error", code: "not_available", isAuthError: false,
            error: `${err.message}`,
            nextStep: `This feature isn't available on ${state.appUrl} (older or differently configured instance). Don't retry; say so and use another tool.`,
        };
    }
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof NotAuthenticatedError || message.includes("AUTH_ERROR")) {
        return {
            type: "error", code: "not_logged_in", isAuthError: true,
            error: `Not logged in to OpenReplay (${state.appUrl}).`,
            nextStep: LOGIN_STEPS,
        };
    }
    // fetch() failures: DNS, refused connection, TLS, offline.
    const cause = (err as any)?.cause;
    if (err instanceof TypeError && /fetch failed/i.test(message)) {
        const why = cause?.code || cause?.message;
        return {
            type: "error", code: "unreachable", isAuthError: false,
            error: `Could not reach ${state.appUrl}${why ? ` (${why})` : ""}.`,
            nextStep: "Check the instance URL with get_auth_status; configure_backend changes it. Otherwise it's the network or the instance is down.",
        };
    }
    if ((err as any)?.name === "TimeoutError" || (err as any)?.name === "AbortError") {
        return {
            type: "error", code: "timeout", isAuthError: false,
            error: "The request to OpenReplay timed out.",
            nextStep: "Retry with a shorter date range.",
        };
    }
    return {type: "error", code: "error", error: message || "Unknown error", isAuthError: false};
}

export function errorResult(err: unknown) {
    const info = describeError(err);
    console.error(`[SERVER] tool error (${info.code}):`, err);
    return {
        content: [{type: "text" as const, text: JSON.stringify(info)}],
        isError: true,
    };
}
