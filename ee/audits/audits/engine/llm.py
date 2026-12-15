"""AI calls for the audit report.

Providers, same prompts:
  - bedrock: Claude on AWS Bedrock through boto3 (what melonade uses in
    production). Needs a valid AWS session; credentials are taken from the
    environment or from ~/.token_file.
  - gemini: Google Gemini on Vertex AI through google-genai. Any model id that
    starts with "gemini" (e.g. gemini-4-hydrogen) goes there, whatever the
    provider; provider "gemini" only means no Bedrock client is made. Inside
    melonade the client comes from utils/genai_helper.py (the deployment's
    credentials); elsewhere from gcloud application-default credentials with
    GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_LOCATION (default global).
  - claude-cli: the local `claude` CLI in print mode, with no tools, no MCP
    servers and no project settings. Needs no AWS session.
`auto` picks bedrock when the AWS session is valid and falls back to the CLI.

Answers are cached on disk by a hash of (provider model id, system, prompt),
so re-running a stage costs nothing and a report can be rebuilt after a
renderer change. The prompts are plain files under prompts/.
"""
import hashlib
import json
import os
import re
import subprocess
import tempfile
import time
import threading
from concurrent.futures import ThreadPoolExecutor

from .db import setting

ENGINE_DIR = os.path.dirname(os.path.abspath(__file__))
PROMPTS_DIR = os.path.join(ENGINE_DIR, "prompts")


def read_template(name, prompts_dir=None, templates=None):
    """Prompt text by name: an override in `templates`, else `prompts_dir`, else prompts/.
    `system` is the system prompt; it is stripped so its cache keys match the old constant."""
    if templates and name in templates:
        text = templates[name]
    else:
        path = os.path.join(prompts_dir or PROMPTS_DIR, name + ".md")
        if not os.path.exists(path):
            path = os.path.join(PROMPTS_DIR, name + ".md")
        with open(path) as f:
            text = f.read()
    return text.strip() if name == "system" else text


PLACEHOLDER = re.compile(r"\{\{(\w+)\}\}")


def fill(text, variables, name="prompt"):
    """Put the variables into a template; every {{name}} in the template must be filled.

    One pass over the template: inserted values are never searched again, so session
    data that happens to contain "{{name}}" (an unrendered UI template is exactly what an
    audit finds) is passed through as text instead of failing the stage."""
    missing = sorted({m for m in PLACEHOLDER.findall(text) if m not in variables})
    if missing:
        raise LLMError(f"prompt {name}: unfilled variables {missing}")

    def value(m):
        v = variables.get(m.group(1))
        return v if isinstance(v, str) else json.dumps(v, ensure_ascii=False)
    return PLACEHOLDER.sub(value, text)


SYSTEM = read_template("system")


class LLMError(RuntimeError):
    pass


class CacheMiss(LLMError):
    """Raised in cache-only mode when a stage has no stored answer."""
    def __init__(self, stage):
        super().__init__(f"no cached answer for stage {stage}")
        self.stage = stage


BEDROCK_MODELS = {
    "sonnet": setting("AUDIT_BEDROCK_SONNET") or "global.anthropic.claude-sonnet-5-5",
    "haiku": setting("AUDIT_BEDROCK_HAIKU") or "global.anthropic.claude-haiku-5-5",
}
BEDROCK_REGION = setting("AUDIT_BEDROCK_REGION") or "us-east-1"


def _aws_credentials():
    """AWS session from the environment, else from ~/.token_file (written by
    the `mfa` alias). Returns kwargs for boto3.Session, or {} for the default
    credential chain."""
    if os.environ.get("AWS_SESSION_TOKEN") or os.environ.get("AWS_PROFILE"):
        return {}
    path = os.path.expanduser(os.environ.get("AUDIT_AWS_TOKEN_FILE", "~/.token_file"))
    found = {}
    if os.path.exists(path):
        with open(path) as f:
            for line in f:
                m = re.match(r"\s*(?:export\s+)?(AWS_[A-Z_]+)=['\"]?([^'\"\s]+)", line)
                if m:
                    found[m.group(1)] = m.group(2)
    if "AWS_ACCESS_KEY_ID" in found and "AWS_SECRET_ACCESS_KEY" in found:
        return {"aws_access_key_id": found["AWS_ACCESS_KEY_ID"], "aws_secret_access_key": found["AWS_SECRET_ACCESS_KEY"],
                "aws_session_token": found.get("AWS_SESSION_TOKEN") or found.get("AWS_SECURITY_TOKEN")}
    return {}


def is_gemini(model):
    """A model served by Vertex AI rather than Bedrock."""
    return str(model or "").strip().lower().startswith("gemini")


GEMINI_MAX_OUTPUT = 65536          # thinking tokens count against it
GEMINI_TIMEOUT_MS = 600_000
GEMINI_ATTEMPTS = 5                # rate limits and server errors; bad answers are retried by LLM._call
GEMINI_RETRY_CODES = {408, 429, 500, 502, 503, 504}


def gemini_client():
    """A google-genai client for Vertex AI, or raise LLMError saying why there is none."""
    try:
        from google import genai
    except ImportError:
        raise LLMError("google-genai is not installed (pip install google-genai)") from None
    try:   # inside melonade: the same credentials as the vision pipeline (AWS WIF on ECS)
        from utils.genai_helper import get_genai_client
    except Exception:
        get_genai_client = None
    try:
        if get_genai_client is not None:
            return get_genai_client()
        project = setting("GOOGLE_CLOUD_PROJECT")
        if not project:
            raise LLMError("GOOGLE_CLOUD_PROJECT is not set")
        return genai.Client(vertexai=True, project=project, location=setting("GOOGLE_CLOUD_LOCATION") or "global")
    except Exception as e:
        raise LLMError(f"no Gemini client ({str(e)[:200]}). Locally: gcloud auth application-default login") from None


def bedrock_client(region=None):
    """A Bedrock runtime client, or raise LLMError saying why there is none."""
    try:
        import boto3
        from botocore.config import Config
    except ImportError:
        raise LLMError("boto3 is not installed") from None
    try:
        session = boto3.Session(region_name=region or BEDROCK_REGION, **_aws_credentials())
        session.client("sts").get_caller_identity()
    except Exception as e:  # expired MFA session, no credentials, no network
        raise LLMError(f"no valid AWS session ({str(e)[:160]}). Run the `mfa` alias, then retry.") from None
    return session.client("bedrock-runtime", config=Config(read_timeout=600, retries={"max_attempts": 6, "mode": "adaptive"}))


class LLM:
    """`provider`: auto | bedrock | gemini | claude-cli | cache. `cache` answers only from the
    cache (with Bedrock cache keys) and raises CacheMiss instead of calling a model.
    Gemini model ids go to Vertex AI with any provider; `gemini` makes no Bedrock client.
    `prompts_dir` / `templates` replace prompt files; `inference` is {maxTokens, effort}
    for Bedrock and becomes part of the cache key when set.

    `hooks` lets a caller follow and stop the run (the audits worker): an object with
    any of `bind(llm)` (this client exists; the caller can read usage() even when the
    run fails later), `planned(stage, n)` (a parallel stage is about to make n calls),
    `before(stage)` (called before every call; raising stops the run before the model
    is asked) and `after(stage)` (a call returned an answer, cached or not)."""

    def __init__(self, cache_dir, workers=4, provider="auto", region=None, prompts_dir=None, templates=None,
                 inference=None, hooks=None):
        self.cache_dir = os.path.join(cache_dir, "llm")
        os.makedirs(self.cache_dir, exist_ok=True)
        self.workers = workers
        self.lock = threading.Lock()
        self.calls, self.cached, self.cost = 0, 0, 0.0
        self.tokens_in, self.tokens_out, self.tokens_thinking = 0, 0, 0
        self.by_stage = {}
        self.seconds = 0.0
        self._local = threading.local()   # the usage of this thread's last model call
        self._gemini = None
        self._gemini_lock = threading.Lock()
        self.region = region or BEDROCK_REGION
        self.prompts_dir = prompts_dir
        self.templates = dict(templates or {})
        self.inference = {k: v for k, v in (inference or {}).items() if v not in (None, "", 0)}
        self.used_templates = {}
        self.hooks = hooks
        self.system = self.template("system")
        self.cwd = None              # a scratch dir for the claude CLI, made only if the CLI is used
        self.bedrock = None
        self.cache_only = provider == "cache"
        if provider in ("auto", "bedrock"):
            try:
                self.bedrock = bedrock_client(self.region)
            except LLMError as e:
                if provider == "bedrock":
                    raise
                print(f"[llm] Bedrock unavailable: {e} Falling back to the local claude CLI.", flush=True)
        if provider == "gemini":
            self.provider = "gemini"
        else:
            self.provider = "cache" if self.cache_only else ("bedrock" if self.bedrock else "claude-cli")
        self._hook("bind", self)

    def model_id(self, model):
        return BEDROCK_MODELS.get(model, model) if (self.bedrock or self.cache_only) else model

    def template(self, name):
        text = read_template(name, self.prompts_dir, self.templates)
        self.used_templates[name] = hashlib.sha256(text.encode()).hexdigest()[:10]
        return text

    def prompt(self, name, **variables):
        return fill(self.template(name), variables, name)

    def cache_key(self, prompt, model):
        base = f"{self.model_id(model)}\n{self.system}\n{prompt}"
        if self.inference:  # only when set, so caches written before options existed still match
            base += "\n" + json.dumps(self.inference, sort_keys=True)
        return hashlib.sha256(base.encode()).hexdigest()[:24]

    def converse(self, prompt, model, inference=None, system=None):
        """One Bedrock call, no cache and no validation. Returns text, usage, stop reason and time."""
        if not self.bedrock:
            raise LLMError("this needs Bedrock; the AWS session is missing or expired (run the `mfa` alias)")
        inf = {**self.inference, **{k: v for k, v in (inference or {}).items() if v not in (None, "", 0)}}
        kw = dict(modelId=self.model_id(model), system=[{"text": system if system is not None else self.system}],
                  messages=[{"role": "user", "content": [{"text": prompt}]}],
                  inferenceConfig={"maxTokens": int(inf.get("maxTokens") or 16000)})
        if inf.get("effort"):
            kw["additionalModelRequestFields"] = {"output_config": {"effort": inf["effort"]}}
        t0 = time.time()
        try:
            r = self.bedrock.converse(**kw)
        except Exception as e:
            raise LLMError(f"Bedrock call failed: {str(e)[:300]}") from None
        u = r.get("usage", {})
        self._count(u.get("inputTokens", 0), u.get("outputTokens", 0))
        return {"text": "".join(b.get("text", "") for b in r["output"]["message"]["content"]),
                "stopReason": r.get("stopReason"), "modelId": kw["modelId"], "ms": round((time.time() - t0) * 1000),
                "usage": {"input": u.get("inputTokens", 0), "output": u.get("outputTokens", 0)}}

    def _invoke_bedrock(self, prompt, model):
        r = self.converse(prompt, model)
        if r["stopReason"] == "max_tokens":
            raise LLMError("the answer was cut off at the token limit")
        return r["text"], 0.0

    def _count(self, tokens_in, tokens_out, thinking=0):
        with self.lock:
            self.tokens_in += tokens_in
            self.tokens_out += tokens_out
            self.tokens_thinking += thinking
        self._local.usage = {"in": tokens_in, "out": tokens_out, "thinking": thinking}

    def gemini(self):
        with self._gemini_lock:
            if self._gemini is None:
                self._gemini = gemini_client()
            return self._gemini

    def _invoke_gemini(self, prompt, model):
        """One Vertex AI call in JSON mode. Rate limits and server errors are retried here
        with backoff; an empty answer comes back as "" so LLM._call asks again."""
        from google.genai import errors, types
        client = self.gemini()
        cfg = types.GenerateContentConfig(
            system_instruction=self.system, response_mime_type="application/json",
            max_output_tokens=int(self.inference.get("maxTokens") or GEMINI_MAX_OUTPUT),
            http_options=types.HttpOptions(timeout=GEMINI_TIMEOUT_MS))
        delay, last = 2.0, None
        for attempt in range(GEMINI_ATTEMPTS):
            try:
                r = client.models.generate_content(model=model, contents=prompt, config=cfg)
                break
            except errors.APIError as e:
                last = f"{e.code}: {str(e)[:200]}"
                if e.code not in GEMINI_RETRY_CODES:
                    raise LLMError(f"Gemini call failed ({last})") from None
            except Exception as e:  # network errors and timeouts
                last = f"{type(e).__name__}: {str(e)[:200]}"
            if attempt + 1 < GEMINI_ATTEMPTS:
                time.sleep(delay)
                delay = min(delay * 2, 30)
        else:
            raise LLMError(f"Gemini call failed after {GEMINI_ATTEMPTS} attempts ({last})")
        u = r.usage_metadata
        thinking = (getattr(u, "thoughts_token_count", 0) or 0) if u else 0
        self._count((getattr(u, "prompt_token_count", 0) or 0) if u else 0,
                    ((getattr(u, "candidates_token_count", 0) or 0) if u else 0) + thinking, thinking)
        cand = (r.candidates or [None])[0]
        finish = getattr(getattr(cand, "finish_reason", None), "name", "") or ""
        if finish == "MAX_TOKENS":
            raise LLMError("the answer was cut off at the token limit")
        text = r.text or ""
        if not text.strip():
            print(f"[llm] {model} returned no text (finish reason {finish or '-'})", flush=True)
        return text, 0.0

    def _invoke(self, prompt, model):
        if is_gemini(model):
            return self._invoke_gemini(prompt, model)
        if self.bedrock:
            return self._invoke_bedrock(prompt, model)
        if self.provider == "gemini":
            raise LLMError(f"{model} is not a Gemini model, and this run has no Bedrock client")
        if self.cwd is None:
            self.cwd = tempfile.mkdtemp(prefix="audit-llm-")
        cmd = ["claude", "-p", "--model", model, "--tools", "", "--strict-mcp-config", "--disable-slash-commands",
               "--no-session-persistence", "--setting-sources", "", "--system-prompt", self.system, "--output-format", "json"]
        try:
            out = subprocess.run(cmd, input=prompt, capture_output=True, text=True, timeout=600, cwd=self.cwd)
        except FileNotFoundError:
            raise LLMError("the `claude` CLI is not on PATH") from None
        except subprocess.TimeoutExpired:
            raise LLMError("AI call timed out after 600s") from None
        if out.returncode != 0:
            raise LLMError(f"claude exited {out.returncode}: {(out.stderr or out.stdout)[:400]}")
        try:
            envelope = json.loads(out.stdout)
        except json.JSONDecodeError:
            raise LLMError("unexpected CLI output: " + out.stdout[:300]) from None
        if envelope.get("is_error"):
            raise LLMError("AI call failed: " + str(envelope.get("result"))[:400])
        return envelope.get("result") or "", float(envelope.get("total_cost_usd") or 0)

    @staticmethod
    def parse(text):
        return LLM._parse(text)

    @staticmethod
    def _parse(text):
        text = text.strip()
        text = re.sub(r"^```(?:json)?\s*|\s*```$", "", text)
        try:
            return json.loads(text)
        except json.JSONDecodeError:
            pass
        start = min([i for i in (text.find("{"), text.find("[")) if i >= 0], default=-1)
        if start < 0:
            raise ValueError("no JSON in the answer")
        # the first complete JSON value; a model sometimes adds a note or a second value after it
        value, _ = json.JSONDecoder().raw_decode(text[start:])
        return value

    def _hook(self, name, *args):
        fn = getattr(self.hooks, name, None) if self.hooks is not None else None
        if fn:
            fn(*args)

    def call(self, stage, prompt, model, validate=None, retries=2):
        """Return parsed JSON. `validate(data)` may raise ValueError with a
        message; the message is sent back to the model on the retry."""
        self._hook("before", stage)
        data = self._call(stage, prompt, model, validate, retries)
        self._hook("after", stage)
        return data

    def _call(self, stage, prompt, model, validate=None, retries=2):
        path = os.path.join(self.cache_dir, f"{stage}-{self.cache_key(prompt, model)}.json")
        if os.path.exists(path):
            try:
                with open(path) as f:
                    data = json.load(f)
            except (OSError, json.JSONDecodeError):
                data = None          # a cut-off cache file (full disk, killed run): ask again
            if data is not None:
                with self.lock:
                    self.cached += 1
                return data
        if self.cache_only:
            raise CacheMiss(stage)
        attempt_prompt, last = prompt, None
        for _ in range(retries + 1):
            t0 = time.time()
            self._local.usage = None
            text, cost = self._invoke(attempt_prompt, model)
            took = time.time() - t0
            if os.environ.get("AUDIT_LLM_DEBUG"):
                print(f"  [llm] {stage} {model} {round(took)}s in={len(attempt_prompt)} out={len(text)}", flush=True)
            u = getattr(self._local, "usage", None) or {}
            with self.lock:
                self.calls += 1
                self.cost += cost
                self.seconds += took
                st = self.by_stage.setdefault(stage, {"calls": 0, "model": self.model_id(model), "rejected": 0,
                                                      "seconds": 0.0, "tokensIn": 0, "tokensOut": 0,
                                                      "tokensThinking": 0})
                st["calls"] += 1
                st["seconds"] = round(st["seconds"] + took, 1)
                st["tokensIn"] += u.get("in", 0)
                st["tokensOut"] += u.get("out", 0)
                st["tokensThinking"] += u.get("thinking", 0)
            try:
                data = self._parse(text)
                if validate:
                    validate(data)
            except (ValueError, KeyError, TypeError, AttributeError, IndexError) as e:
                # AttributeError/IndexError: a validator met the wrong shape (a list where an
                # object was asked for); that is a bad answer to retry, not a crash
                last = str(e) if not isinstance(e, AttributeError) else f"wrong JSON shape ({e})"
                with self.lock:
                    self.by_stage[stage]["rejected"] += 1
                attempt_prompt = (prompt + "\n\nYour previous answer was rejected: " + last[:600] +
                                  "\nReturn the corrected JSON only.")
                continue
            try:                     # write then rename, so a failed write never leaves half a file
                with open(path + ".tmp", "w") as f:
                    json.dump(data, f, ensure_ascii=False)
                os.replace(path + ".tmp", path)
            except OSError as e:
                print(f"[llm] could not cache the {stage} answer ({e}); continuing without the cache", flush=True)
            return data
        raise LLMError(f"stage {stage}: no valid answer after {retries + 1} attempts ({last})")

    def map(self, stage, prompts, model, validate=None):
        """Run many prompts in parallel, keeping order. `validate` may be one
        function or a list aligned with `prompts`."""
        vals = validate if isinstance(validate, list) else [validate] * len(prompts)
        self._hook("planned", stage, len(prompts))
        with ThreadPoolExecutor(max_workers=self.workers) as pool:
            return list(pool.map(lambda pv: self.call(stage, pv[0], model, pv[1]), zip(prompts, vals)))

    def by_model(self):
        """Calls, tokens and call time per model id, summed over the stages (prices are per model).
        tokensOut includes thinking tokens; tokensThinking is the part of it a provider reports."""
        out = {}
        with self.lock:
            for st in self.by_stage.values():
                m = out.setdefault(st["model"], {"calls": 0, "tokensIn": 0, "tokensOut": 0, "tokensThinking": 0, "seconds": 0.0})
                for k in ("calls", "tokensIn", "tokensOut", "tokensThinking"):
                    m[k] += st.get(k, 0)
                m["seconds"] = round(m["seconds"] + st["seconds"], 1)
        return out

    def usage(self):
        return {"provider": self.provider, "calls": self.calls, "fromCache": self.cached, "costUsd": round(self.cost, 2),
                "tokensIn": self.tokens_in, "tokensOut": self.tokens_out, "tokensThinking": self.tokens_thinking,
                "callSeconds": round(self.seconds, 1), "byStage": self.by_stage, "byModel": self.by_model(),
                "region": self.region if self.bedrock else None, "inference": self.inference,
                "promptVersions": dict(sorted(self.used_templates.items()))}
