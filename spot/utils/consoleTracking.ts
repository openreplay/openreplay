import { pageMessages } from "~/utils/pageMessages";

function printString(arg) {
  const printError =
    "InstallTrigger" in window // detect Firefox
    ? (e) => e.message + "\n" + e.stack
    : (e) => e.stack || e.message;

  if (arg === undefined) {
    return "undefined";
  }
  if (arg === null) {
    return "null";
  }
  if (arg instanceof Error) {
    return printError(arg);
  }
  if (Array.isArray(arg)) {
    return `Array(${arg.length})`;
  }
  return String(arg);
}

function printFloat(arg) {
  if (typeof arg !== "number") return "NaN";
  return arg.toString();
}

function printInt(arg) {
  if (typeof arg !== "number") return "NaN";
  return Math.floor(arg).toString();
}

function printObject(arg) {
  const printError =
    "InstallTrigger" in window // detect Firefox
    ? (e) => e.message + "\n" + e.stack
    : (e) => e.stack || e.message;

  if (arg === undefined) {
    return "undefined";
  }
  if (arg === null) {
    return "null";
  }
  if (arg instanceof Error) {
    return printError(arg);
  }
  if (Array.isArray(arg)) {
    const length = arg.length;
    const values = arg.slice(0, 10).map(printString).join(", ");
    return `Array(${length})[${values}]`;
  }
  if (typeof arg === "object") {
    const res: string[] = [];
    let i = 0;
    for (const k in arg) {
      if (++i === 10) {
        break;
      }
      const v = arg[k];
      res.push(k + ": " + printString(v));
    }
    return "{" + res.join(", ") + "}";
  }
  return arg.toString();
}

function printf(args) {
  if (typeof args[0] === "string") {
    args.unshift(
      args.shift().replace(/%(o|s|f|d|i)/g, (s, t) => {
        const arg = args.shift();
        if (arg === undefined) return s;
        switch (t) {
          case "o":
            return printObject(arg);
          case "s":
            return printString(arg);
          case "f":
            return printFloat(arg);
          case "d":
          case "i":
            return printInt(arg);
          default:
            return s;
        }
      }),
    );
  }
  return args.map(printObject).join(" ");
}

const consoleMethods = ["log", "info", "warn", "error", "debug", "assert"];

export const patchConsole = (console, ctx) => {
  let n = 0;
  let errors = 0;
  const int = setInterval(() => {
    n = 0;
    errors = 0;
  }, 1000);
  let active = true;

  const sendConsoleLog = (level, args) => {
    const msg = printf(args);
    const truncated =
      msg.length > 5000 ? `Truncated: ${msg.slice(0, 5000)}...` : msg;
    const logs = [{ level, msg: truncated, time: Date.now() }];
    window.postMessage({ type: pageMessages.injected.bumpLogs, logs }, "*");
  };

  // errors have their own allowance: chatty logging must not push them out
  const track = (level, args) => {
    if (level === "error" ? ++errors > 10 : ++n > 10) return;
    try {
      sendConsoleLog(level, args);
    } catch (e) {
      // never let capture break the page's own logging
    }
  };

  const onError = (e) => {
    // browsers report this one to listeners but not to the console
    if (e.message?.startsWith("ResizeObserver loop")) return;
    track("error", ["Uncaught", e.error ?? e.message]);
  };
  const onRejection = (e) =>
    track("error", ["Uncaught (in promise)", e.reason]);
  ctx.addEventListener("error", onError);
  ctx.addEventListener("unhandledrejection", onRejection);

  const handler = (level) => ({
    apply: function (target, thisArg, argumentsList) {
      Reflect.apply(target, ctx, argumentsList);
      // a reference to the wrapper taken during the recording keeps working after it
      if (active) track(level, [...argumentsList]);
    },
  });

  const patched: Record<string, { original: any; proxy: any }> = {};
  consoleMethods.forEach((method) => {
    const original = ctx.console[method];
    if (typeof original !== "function") return;
    const proxy = new Proxy(original, handler(method));
    console[method] = proxy;
    patched[method] = { original, proxy };
  });

  return () => {
    active = false;
    clearInterval(int);
    ctx.removeEventListener("error", onError);
    ctx.removeEventListener("unhandledrejection", onRejection);
    for (const method in patched) {
      // leave it alone if something else wrapped console after us
      if (console[method] === patched[method].proxy) {
        console[method] = patched[method].original;
      }
    }
  };
};
