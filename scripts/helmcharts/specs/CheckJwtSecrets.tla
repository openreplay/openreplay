--------------------------- MODULE CheckJwtSecrets ---------------------------
(***************************************************************************)
(* Short JWT/SCIM secrets on RELEASE_UPGRADE=1 openreplay -u (v1.28.0 to   *)
(* v2.0.0). 2 parts:                                                       *)
(*  - check_jwt_secrets() in openreplay-cli, called after                  *)
(*    check_clickhouse_password (openreplay-cli:711): each short key in    *)
(*    /var/lib/openreplay/vars.yaml gets a new long value before helm.     *)
(*    With global.orAppSecrets.existingSecret it returns without a write.  *)
(*  - secrets-check, an init container of the pre-upgrade hook Job         *)
(*    databases-migrate (templates/job.yaml, hook weight -5). It reads the *)
(*    Secret that chalice reads and fails the hook when a JWT key is       *)
(*    missing or empty, or a set key of the list is short.                 *)
(* JwtSecretUpgrade.tla proved "write the disk before helm".               *)
(*                                                                         *)
(* RULES                                                                   *)
(*  R1 After a successful run, no key of the list is short in the cluster. *)
(*  R2 An unset key stays unset. A long key never changes. assistKey and   *)
(*     tokenSecret never change.                                           *)
(*  R3 helm changes the cluster Secret at most one time (one logout, one   *)
(*     SCIM break).                                                        *)
(*  R4 The disk is never behind the cluster: a key that changed in the     *)
(*     cluster has the same value in vars.yaml (openreplay -r is safe).    *)
(*  R5 The operator saw the SCIM warning before the CLI changed the        *)
(*     cluster SCIM key. No warning when the CLI changes no SCIM key.      *)
(*     Accepted limit: after a stop, the successful rerun does not show    *)
(*     the warning again (no marker on disk).                              *)
(*  R6 existingSecret: the CLI never writes a key in vars.yaml, helm never *)
(*     writes the user Secret, no SCIM warning.                            *)
(*  R7 The upgrade is ok at some time. Fairness: the operator runs the CLI *)
(*     again after each stop or error (stops are bounded), and the user    *)
(*     fixes a bad Secret at some time (weak fairness of process user).    *)
(*     Without that assumption: a good Secret leads to ok.                 *)
(*  R8 After a successful run chalice does not crash (each JWT key is      *)
(*     present) and no set key of the list is short. Also existingSecret.  *)
(*  R9 Without existingSecret secrets-check never fails: the CLI makes     *)
(*     each set key long before helm.                                      *)
(*                                                                         *)
(* ACTORS AND STATE                                                        *)
(*  cli : one run = one pass of the loop. The environment stops it at any  *)
(*        step (kill, ssh drop, CLI self-update, ClickHouse gate, helm     *)
(*        error). The operator runs it again.                              *)
(*  user: existingSecret only. Changes each bad key of the user Secret to  *)
(*        a long value, at any time, one time.                             *)
(*  disk = vars.yaml, tmp = merged vars.yaml of the run, secret = the      *)
(*  Secret that chalice reads: or-secrets (written by helm, = disk at the  *)
(*  start), or the user Secret with existingSecret (any state at start).   *)
(*                                                                         *)
(* VALUES   0 unset in vars.yaml / missing or empty in a Secret,           *)
(*          1 short (set, < 30 chars), 2 long (not from the CLI),          *)
(*          3.. a new value from openssl rand -hex 64.                     *)
(*                                                                         *)
(* KEYS     j1, j2 = 2 of the 6 JWT keys (required by chalice), scim = 1   *)
(*          of the 2 SCIM keys (optional), fixed = assistKey/tokenSecret   *)
(*          (not in the list). The code has one rule for each key, so 2    *)
(*          keys show all pair states (new + short, long + short). All 6   *)
(*          JWT keys are set in a v1.28.0 vars.yaml (v1.28.0:130-136); a   *)
(*          user Secret can lack one (jwt-mcp-secret).                     *)
(*                                                                         *)
(* FACTS                                                                   *)
(*  - or-secrets is a pre-upgrade hook, weight -6 (templates/secrets.yaml  *)
(*    :34), so helm writes it before secrets-check runs and the --atomic   *)
(*    rollback does not put the old Secret back. With existingSecret it    *)
(*    has no app keys (:12).                                               *)
(*  - The Job is rendered only on a version change (job.yaml:21-22). The   *)
(*    post-upgrade hook writes ConfigMap openreplay-version                *)
(*    (templates/configmap.yaml:26), so a rerun after a helm success has   *)
(*    no Job (migrated = TRUE).                                            *)
(*  - chalice v2.0.0: short key = warning only; missing or empty JWT key = *)
(*    SecretError, crash loop (env_secrets.py). chalice has no             *)
(*    readinessProbe, so helm --wait can pass before the crash: Wait can   *)
(*    always succeed in the model (worst case).                            *)
(*  LIMITS: forceMigration, skipMigration, openreplay -r and a user who    *)
(*  makes a good Secret bad again are not in the model.                    *)
(*                                                                         *)
(* CONSTANTS                                                               *)
(*  Mode "perKey"  : design. A key gets a new value if it is short.        *)
(*       "allShort": bug. New values only if all set keys are short.       *)
(*       "group"   : bug. One check (first key) decides for all keys.      *)
(*  Warn "before"  : design. Warning, then the write of the SCIM key.      *)
(*       "after"   : bug. Write, then warning.                             *)
(*       "end"     : bug. Warning when the run ends, from CLI memory.      *)
(*  ExistingRule "return": design. "err": bug, log err with existingSecret.*)
(*  Check TRUE: design. FALSE: bug, no secrets-check.                      *)
(*  ExistingSet: the existingSecret cases to check ({FALSE, TRUE} = both). *)
(*  A step that does nothing in a variant is a no-op; a stop there is the  *)
(*  same as a stop at the next step.                                       *)
(***************************************************************************)
EXTENDS Naturals, Sequences

CONSTANTS Mode, Warn, ExistingRule, Check, ExistingSet,
          JwtInit, ScimInit, UserJwtInit, MaxStops

Unset == 0
Short == 1
OrigLong == 2
FirstNew == 3

ASSUME /\ Mode \in {"perKey", "allShort", "group"}
       /\ Warn \in {"before", "after", "end"}
       /\ ExistingRule \in {"return", "err"}
       /\ Check \in BOOLEAN
       /\ ExistingSet # {} /\ ExistingSet \subseteq BOOLEAN
       /\ JwtInit # {} /\ JwtInit \subseteq {Short, OrigLong}
       /\ ScimInit # {} /\ ScimInit \subseteq {Unset, Short, OrigLong}
       /\ UserJwtInit # {} /\ UserJwtInit \subseteq {Unset, Short, OrigLong}
       /\ MaxStops \in Nat

KeyList == <<"j1", "j2", "scim">>      \* the order of the loop in the code
ListKeys == {"j1", "j2", "scim"}
JwtKeys == {"j1", "j2"}                \* required by chalice
AllKeys == ListKeys \cup {"fixed"}
Vals == 0..(FirstNew + Len(KeyList))

IsScim(k) == k = "scim"
IsNew(v) == v >= FirstNew

KeySets(jwt) == {d \in [AllKeys -> {Unset, Short, OrigLong}] :
                   /\ d["j1"] \in jwt
                   /\ d["j2"] \in jwt
                   /\ d["scim"] \in ScimInit
                   /\ d["fixed"] = Short}
InitDisks == KeySets(JwtInit)
UserSecrets == KeySets(UserJwtInit)

\* One decision for all keys (bug modes only), from one read of the disk.
GroupRule(d) == CASE Mode = "allShort" -> \A k \in ListKeys : d[k] # Unset => d[k] = Short
                  [] Mode = "group"    -> d[KeyList[1]] = Short
                  [] OTHER             -> FALSE

\* Does key k get a new value?
Rotate(d, k, g) == CASE Mode = "perKey"   -> d[k] = Short
                     [] Mode = "allShort" -> g /\ d[k] # Unset
                     [] Mode = "group"    -> g

\* What secrets-check tests on the Secret that chalice reads.
ChaliceRuns(s) == \A k \in JwtKeys : s[k] # Unset
NoShortKey(s) == \A k \in ListKeys : s[k] # Short
CheckPasses(s) == ChaliceRuns(s) /\ NoShortKey(s)

\* The user Secret after the user fixes it.
FixedSecret(s) == [k \in AllKeys |->
                     IF (k \in ListKeys /\ s[k] = Short) \/ (k \in JwtKeys /\ s[k] = Unset)
                     THEN OrigLong ELSE s[k]]

(* --algorithm CheckJwtSecrets
variables
  existing \in ExistingSet,  \* global.orAppSecrets.existingSecret is set
  disk \in InitDisks,        \* /var/lib/openreplay/vars.yaml
  orig = disk,               \* the install values (never changes)
  secret \in IF existing THEN UserSecrets ELSE {disk},
  secret0 = secret,          \* the Secret at the start (never changes)
  tmp = disk,                \* merged vars.yaml in the tmp dir
  migrated = FALSE,          \* ConfigMap openreplay-version = v2.0.0
  result = "none",           \* last CLI result: "none" | "ok" | "err"
  lastErr = "none",          \* where the last err came from: "cli" | "hook" | "helm"
  stops = 0,
  nextId = FirstNew,
  changes = 0,               \* helm changes of the cluster Secret
  warned = FALSE,            \* the operator saw the SCIM warning
  \* CLI memory, lost on a stop
  i = 1,
  rot = FALSE,
  group = FALSE,
  rotScim = FALSE;

define
  TypeOK ==
    /\ existing \in BOOLEAN /\ migrated \in BOOLEAN /\ warned \in BOOLEAN
    /\ disk \in [AllKeys -> Vals] /\ orig \in [AllKeys -> Vals]
    /\ secret \in [AllKeys -> Vals] /\ secret0 \in [AllKeys -> Vals]
    /\ tmp \in [AllKeys -> Vals]
    /\ result \in {"none", "ok", "err"}
    /\ lastErr \in {"none", "cli", "hook", "helm"}
    /\ stops \in 0..MaxStops
    /\ nextId \in Vals /\ changes \in 0..(MaxStops + 1)
    /\ i \in 1..(Len(KeyList) + 1)
    /\ rot \in BOOLEAN /\ group \in BOOLEAN /\ rotScim \in BOOLEAN

  \* The CLI (through helm) changed the cluster SCIM key.
  ScimChanged == ~existing /\ secret["scim"] # orig["scim"]

  \* R1
  NoShortKeyAfterOk == result = "ok" => NoShortKey(secret)
  \* R2
  UnsetStaysUnset ==
    \A k \in AllKeys : orig[k] = Unset =>
      disk[k] = Unset /\ (~existing => secret[k] = Unset)
  LongKeysNeverChange ==
    \A k \in AllKeys : orig[k] = OrigLong =>
      disk[k] = OrigLong /\ (~existing => secret[k] = OrigLong)
  FixedKeysNeverChange == disk["fixed"] = orig["fixed"] /\ secret["fixed"] = secret0["fixed"]
  \* R3
  AtMostOneChange == changes <= 1
  \* R4
  DiskNotBehindCluster ==
    ~existing => \A k \in AllKeys : secret[k] # orig[k] => disk[k] = secret[k]
  \* R5
  ScimWarnedBeforeChange == ScimChanged => warned
  ScimWarnedWhenOk == (result = "ok" /\ ScimChanged) => warned
  NoFalseScimWarning == (result = "ok" /\ warned) => ScimChanged
  \* R6
  ExistingSecretNoTouch ==
    existing => /\ disk = orig
                /\ ~warned
                /\ changes = 0
                /\ secret \in {secret0, FixedSecret(secret0)}
  \* R8
  OkMeansGoodSecrets == result = "ok" => CheckPasses(secret)
  \* R9
  HookErrOnlyWithExistingSecret == lastErr = "hook" => existing
  \* R7
  EventuallyOk == <>(result = "ok")
  GoodSecretLeadsToOk == CheckPasses(secret) ~> (result = "ok")

  \* Reach: each one must FAIL on the design.
  NeverOkWithNewKeys ==
    ~(result = "ok" /\ changes = 1 /\ warned
        /\ \A k \in ListKeys : IsNew(secret[k]) /\ disk[k] = secret[k])
  NeverStopBetweenWrites ==
    ~(pc["cli"] = "Gate" /\ IsNew(disk["j1"]) /\ disk["j2"] = Short)
  NeverHookErr == lastErr # "hook"
end define;

fair process cli = "cli"
begin
Run:
  while result # "ok" do
    \* A new run: the CLI memory is empty.
    i := 1; rot := FALSE; group := FALSE; rotScim := FALSE;
    \* existingSecret gate. A stop here is also: CLI self-update, ClickHouse gate.
    Gate:
      either
        if existing then
          if ExistingRule = "err" then
            result := "err"; lastErr := "cli";   \* log err = exit
            goto Run;
          else
            goto Merge;                          \* return, no write (like :502)
          end if;
        else
          group := GroupRule(disk);
        end if;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    Keys:
      while i <= Len(KeyList) do
        rot := Rotate(disk, KeyList[i], group);   \* yq read
        if ~rot then
          i := i + 1;
        else
          if IsScim(KeyList[i]) then
            KWarn:   \* log warn "connect SCIM again in your IdP"
              either
                if Warn = "before" then
                  warned := TRUE;
                end if;
              or
                await stops < MaxStops; stops := stops + 1; goto Run;
              end either;
          end if;
          KWrite:    \* one write for this key
            either
              disk[KeyList[i]] := nextId;
              nextId := nextId + 1;
              if IsScim(KeyList[i]) then
                rotScim := TRUE;
              end if;
            or
              await stops < MaxStops; stops := stops + 1; goto Run;
            end either;
          KAfter:
            either
              if IsScim(KeyList[i]) /\ Warn = "after" then
                warned := TRUE;
              end if;
              i := i + 1;
            or
              await stops < MaxStops; stops := stops + 1; goto Run;
            end either;
        end if;
      end while;
    \* :719-:729 copy vars.yaml to tmp and merge (old values win).
    Merge:
      either
        tmp := disk;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    \* helm upgrade, pre-upgrade hook weight -6: Secret or-secrets.
    Helm:
      either
        if ~existing then
          if secret # tmp then
            changes := changes + 1;
          end if;
          secret := tmp;
        end if;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    \* pre-upgrade hook weight -5: secrets-check in the Job databases-migrate.
    \* A failed hook: helm upgrade fails, --atomic rollback, the old release stays.
    Hook:
      either
        if Check /\ ~migrated /\ ~CheckPasses(secret) then
          result := "err"; lastErr := "hook";
          goto Run;
        end if;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    \* helm --wait --atomic, then the post-upgrade hook (ConfigMap openreplay-version).
    \* On an error helm rolls back; the hook Secret stays.
    Wait:
      either
        migrated := TRUE;
      or
        await stops < MaxStops; stops := stops + 1;
        result := "err"; lastErr := "helm";
        goto Run;
      end either;
    \* :748 save the merged vars.yaml to /var/lib/openreplay.
    Save:
      either
        disk := tmp;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    End:
      either
        if Warn = "end" /\ rotScim then
          warned := TRUE;
        end if;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    Fin:
      either
        result := "ok";
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
  end while;
end process;

\* existingSecret: the user reads the [error] of secrets-check and fixes the
\* Secret. One step, at any time. A no-op when the Secret is good or is or-secrets.
fair process user = "user"
begin
Fix:
  if existing /\ ~CheckPasses(secret) then
    secret := FixedSecret(secret);
  end if;
end process;

end algorithm; *)
\* BEGIN TRANSLATION (chksum(pcal) = "656498ba" /\ chksum(tla) = "fcfad3ea")
VARIABLES pc, existing, disk, orig, secret, secret0, tmp, migrated, result, 
          lastErr, stops, nextId, changes, warned, i, rot, group, rotScim

(* define statement *)
TypeOK ==
  /\ existing \in BOOLEAN /\ migrated \in BOOLEAN /\ warned \in BOOLEAN
  /\ disk \in [AllKeys -> Vals] /\ orig \in [AllKeys -> Vals]
  /\ secret \in [AllKeys -> Vals] /\ secret0 \in [AllKeys -> Vals]
  /\ tmp \in [AllKeys -> Vals]
  /\ result \in {"none", "ok", "err"}
  /\ lastErr \in {"none", "cli", "hook", "helm"}
  /\ stops \in 0..MaxStops
  /\ nextId \in Vals /\ changes \in 0..(MaxStops + 1)
  /\ i \in 1..(Len(KeyList) + 1)
  /\ rot \in BOOLEAN /\ group \in BOOLEAN /\ rotScim \in BOOLEAN


ScimChanged == ~existing /\ secret["scim"] # orig["scim"]


NoShortKeyAfterOk == result = "ok" => NoShortKey(secret)

UnsetStaysUnset ==
  \A k \in AllKeys : orig[k] = Unset =>
    disk[k] = Unset /\ (~existing => secret[k] = Unset)
LongKeysNeverChange ==
  \A k \in AllKeys : orig[k] = OrigLong =>
    disk[k] = OrigLong /\ (~existing => secret[k] = OrigLong)
FixedKeysNeverChange == disk["fixed"] = orig["fixed"] /\ secret["fixed"] = secret0["fixed"]

AtMostOneChange == changes <= 1

DiskNotBehindCluster ==
  ~existing => \A k \in AllKeys : secret[k] # orig[k] => disk[k] = secret[k]

ScimWarnedBeforeChange == ScimChanged => warned
ScimWarnedWhenOk == (result = "ok" /\ ScimChanged) => warned
NoFalseScimWarning == (result = "ok" /\ warned) => ScimChanged

ExistingSecretNoTouch ==
  existing => /\ disk = orig
              /\ ~warned
              /\ changes = 0
              /\ secret \in {secret0, FixedSecret(secret0)}

OkMeansGoodSecrets == result = "ok" => CheckPasses(secret)

HookErrOnlyWithExistingSecret == lastErr = "hook" => existing

EventuallyOk == <>(result = "ok")
GoodSecretLeadsToOk == CheckPasses(secret) ~> (result = "ok")


NeverOkWithNewKeys ==
  ~(result = "ok" /\ changes = 1 /\ warned
      /\ \A k \in ListKeys : IsNew(secret[k]) /\ disk[k] = secret[k])
NeverStopBetweenWrites ==
  ~(pc["cli"] = "Gate" /\ IsNew(disk["j1"]) /\ disk["j2"] = Short)
NeverHookErr == lastErr # "hook"


vars == << pc, existing, disk, orig, secret, secret0, tmp, migrated, result, 
           lastErr, stops, nextId, changes, warned, i, rot, group, rotScim >>

ProcSet == {"cli"} \cup {"user"}

Init == (* Global variables *)
        /\ existing \in ExistingSet
        /\ disk \in InitDisks
        /\ orig = disk
        /\ secret \in IF existing THEN UserSecrets ELSE {disk}
        /\ secret0 = secret
        /\ tmp = disk
        /\ migrated = FALSE
        /\ result = "none"
        /\ lastErr = "none"
        /\ stops = 0
        /\ nextId = FirstNew
        /\ changes = 0
        /\ warned = FALSE
        /\ i = 1
        /\ rot = FALSE
        /\ group = FALSE
        /\ rotScim = FALSE
        /\ pc = [self \in ProcSet |-> CASE self = "cli" -> "Run"
                                        [] self = "user" -> "Fix"]

Run == /\ pc["cli"] = "Run"
       /\ IF result # "ok"
             THEN /\ i' = 1
                  /\ rot' = FALSE
                  /\ group' = FALSE
                  /\ rotScim' = FALSE
                  /\ pc' = [pc EXCEPT !["cli"] = "Gate"]
             ELSE /\ pc' = [pc EXCEPT !["cli"] = "Done"]
                  /\ UNCHANGED << i, rot, group, rotScim >>
       /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                       result, lastErr, stops, nextId, changes, warned >>

Gate == /\ pc["cli"] = "Gate"
        /\ \/ /\ IF existing
                    THEN /\ IF ExistingRule = "err"
                               THEN /\ result' = "err"
                                    /\ lastErr' = "cli"
                                    /\ pc' = [pc EXCEPT !["cli"] = "Run"]
                               ELSE /\ pc' = [pc EXCEPT !["cli"] = "Merge"]
                                    /\ UNCHANGED << result, lastErr >>
                         /\ group' = group
                    ELSE /\ group' = GroupRule(disk)
                         /\ pc' = [pc EXCEPT !["cli"] = "Keys"]
                         /\ UNCHANGED << result, lastErr >>
              /\ stops' = stops
           \/ /\ stops < MaxStops
              /\ stops' = stops + 1
              /\ pc' = [pc EXCEPT !["cli"] = "Run"]
              /\ UNCHANGED <<result, lastErr, group>>
        /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                        nextId, changes, warned, i, rot, rotScim >>

Keys == /\ pc["cli"] = "Keys"
        /\ IF i <= Len(KeyList)
              THEN /\ rot' = Rotate(disk, KeyList[i], group)
                   /\ IF ~rot'
                         THEN /\ i' = i + 1
                              /\ pc' = [pc EXCEPT !["cli"] = "Keys"]
                         ELSE /\ IF IsScim(KeyList[i])
                                    THEN /\ pc' = [pc EXCEPT !["cli"] = "KWarn"]
                                    ELSE /\ pc' = [pc EXCEPT !["cli"] = "KWrite"]
                              /\ i' = i
              ELSE /\ pc' = [pc EXCEPT !["cli"] = "Merge"]
                   /\ UNCHANGED << i, rot >>
        /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                        result, lastErr, stops, nextId, changes, warned, group, 
                        rotScim >>

KWrite == /\ pc["cli"] = "KWrite"
          /\ \/ /\ disk' = [disk EXCEPT ![KeyList[i]] = nextId]
                /\ nextId' = nextId + 1
                /\ IF IsScim(KeyList[i])
                      THEN /\ rotScim' = TRUE
                      ELSE /\ TRUE
                           /\ UNCHANGED rotScim
                /\ pc' = [pc EXCEPT !["cli"] = "KAfter"]
                /\ stops' = stops
             \/ /\ stops < MaxStops
                /\ stops' = stops + 1
                /\ pc' = [pc EXCEPT !["cli"] = "Run"]
                /\ UNCHANGED <<disk, nextId, rotScim>>
          /\ UNCHANGED << existing, orig, secret, secret0, tmp, migrated, 
                          result, lastErr, changes, warned, i, rot, group >>

KAfter == /\ pc["cli"] = "KAfter"
          /\ \/ /\ IF IsScim(KeyList[i]) /\ Warn = "after"
                      THEN /\ warned' = TRUE
                      ELSE /\ TRUE
                           /\ UNCHANGED warned
                /\ i' = i + 1
                /\ pc' = [pc EXCEPT !["cli"] = "Keys"]
                /\ stops' = stops
             \/ /\ stops < MaxStops
                /\ stops' = stops + 1
                /\ pc' = [pc EXCEPT !["cli"] = "Run"]
                /\ UNCHANGED <<warned, i>>
          /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                          result, lastErr, nextId, changes, rot, group, 
                          rotScim >>

KWarn == /\ pc["cli"] = "KWarn"
         /\ \/ /\ IF Warn = "before"
                     THEN /\ warned' = TRUE
                     ELSE /\ TRUE
                          /\ UNCHANGED warned
               /\ pc' = [pc EXCEPT !["cli"] = "KWrite"]
               /\ stops' = stops
            \/ /\ stops < MaxStops
               /\ stops' = stops + 1
               /\ pc' = [pc EXCEPT !["cli"] = "Run"]
               /\ UNCHANGED warned
         /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                         result, lastErr, nextId, changes, i, rot, group, 
                         rotScim >>

Merge == /\ pc["cli"] = "Merge"
         /\ \/ /\ tmp' = disk
               /\ pc' = [pc EXCEPT !["cli"] = "Helm"]
               /\ stops' = stops
            \/ /\ stops < MaxStops
               /\ stops' = stops + 1
               /\ pc' = [pc EXCEPT !["cli"] = "Run"]
               /\ tmp' = tmp
         /\ UNCHANGED << existing, disk, orig, secret, secret0, migrated, 
                         result, lastErr, nextId, changes, warned, i, rot, 
                         group, rotScim >>

Helm == /\ pc["cli"] = "Helm"
        /\ \/ /\ IF ~existing
                    THEN /\ IF secret # tmp
                               THEN /\ changes' = changes + 1
                               ELSE /\ TRUE
                                    /\ UNCHANGED changes
                         /\ secret' = tmp
                    ELSE /\ TRUE
                         /\ UNCHANGED << secret, changes >>
              /\ pc' = [pc EXCEPT !["cli"] = "Hook"]
              /\ stops' = stops
           \/ /\ stops < MaxStops
              /\ stops' = stops + 1
              /\ pc' = [pc EXCEPT !["cli"] = "Run"]
              /\ UNCHANGED <<secret, changes>>
        /\ UNCHANGED << existing, disk, orig, secret0, tmp, migrated, result, 
                        lastErr, nextId, warned, i, rot, group, rotScim >>

Hook == /\ pc["cli"] = "Hook"
        /\ \/ /\ IF Check /\ ~migrated /\ ~CheckPasses(secret)
                    THEN /\ result' = "err"
                         /\ lastErr' = "hook"
                         /\ pc' = [pc EXCEPT !["cli"] = "Run"]
                    ELSE /\ pc' = [pc EXCEPT !["cli"] = "Wait"]
                         /\ UNCHANGED << result, lastErr >>
              /\ stops' = stops
           \/ /\ stops < MaxStops
              /\ stops' = stops + 1
              /\ pc' = [pc EXCEPT !["cli"] = "Run"]
              /\ UNCHANGED <<result, lastErr>>
        /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                        nextId, changes, warned, i, rot, group, rotScim >>

Wait == /\ pc["cli"] = "Wait"
        /\ \/ /\ migrated' = TRUE
              /\ pc' = [pc EXCEPT !["cli"] = "Save"]
              /\ UNCHANGED <<result, lastErr, stops>>
           \/ /\ stops < MaxStops
              /\ stops' = stops + 1
              /\ result' = "err"
              /\ lastErr' = "helm"
              /\ pc' = [pc EXCEPT !["cli"] = "Run"]
              /\ UNCHANGED migrated
        /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, nextId, 
                        changes, warned, i, rot, group, rotScim >>

Save == /\ pc["cli"] = "Save"
        /\ \/ /\ disk' = tmp
              /\ pc' = [pc EXCEPT !["cli"] = "End"]
              /\ stops' = stops
           \/ /\ stops < MaxStops
              /\ stops' = stops + 1
              /\ pc' = [pc EXCEPT !["cli"] = "Run"]
              /\ disk' = disk
        /\ UNCHANGED << existing, orig, secret, secret0, tmp, migrated, result, 
                        lastErr, nextId, changes, warned, i, rot, group, 
                        rotScim >>

End == /\ pc["cli"] = "End"
       /\ \/ /\ IF Warn = "end" /\ rotScim
                   THEN /\ warned' = TRUE
                   ELSE /\ TRUE
                        /\ UNCHANGED warned
             /\ pc' = [pc EXCEPT !["cli"] = "Fin"]
             /\ stops' = stops
          \/ /\ stops < MaxStops
             /\ stops' = stops + 1
             /\ pc' = [pc EXCEPT !["cli"] = "Run"]
             /\ UNCHANGED warned
       /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                       result, lastErr, nextId, changes, i, rot, group, 
                       rotScim >>

Fin == /\ pc["cli"] = "Fin"
       /\ \/ /\ result' = "ok"
             /\ pc' = [pc EXCEPT !["cli"] = "Run"]
             /\ stops' = stops
          \/ /\ stops < MaxStops
             /\ stops' = stops + 1
             /\ pc' = [pc EXCEPT !["cli"] = "Run"]
             /\ UNCHANGED result
       /\ UNCHANGED << existing, disk, orig, secret, secret0, tmp, migrated, 
                       lastErr, nextId, changes, warned, i, rot, group, 
                       rotScim >>

cli == Run \/ Gate \/ Keys \/ KWrite \/ KAfter \/ KWarn \/ Merge \/ Helm
          \/ Hook \/ Wait \/ Save \/ End \/ Fin

Fix == /\ pc["user"] = "Fix"
       /\ IF existing /\ ~CheckPasses(secret)
             THEN /\ secret' = FixedSecret(secret)
             ELSE /\ TRUE
                  /\ UNCHANGED secret
       /\ pc' = [pc EXCEPT !["user"] = "Done"]
       /\ UNCHANGED << existing, disk, orig, secret0, tmp, migrated, result, 
                       lastErr, stops, nextId, changes, warned, i, rot, group, 
                       rotScim >>

user == Fix

(* Allow infinite stuttering to prevent deadlock on termination. *)
Terminating == /\ \A self \in ProcSet: pc[self] = "Done"
               /\ UNCHANGED vars

Next == cli \/ user
           \/ Terminating

Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(cli)
        /\ WF_vars(user)

Termination == <>(\A self \in ProcSet: pc[self] = "Done")

\* END TRANSLATION 
=============================================================================
