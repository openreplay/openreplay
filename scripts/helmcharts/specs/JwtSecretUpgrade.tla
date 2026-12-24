--------------------------- MODULE JwtSecretUpgrade ---------------------------
(***************************************************************************)
(* openreplay -u from v1.28.0 to v2.0.0 with the JWT secrets of a v1.28.0  *)
(* install (20 chars). chalice v2.0.0 exits when a JWT secret has less     *)
(* than 30 chars (api/chalicelib/utils/env_secrets.py).                    *)
(*                                                                         *)
(* A secret value is a number: 0 is the 20-char install value, k > 0 is a  *)
(* new 256-char value. One number stands for all 6 JWT secrets: the CLI   *)
(* reads and writes them together.                                         *)
(*                                                                         *)
(* Actors: the CLI (the operator runs it again after a stop or an error)   *)
(* and the kubelet (chalice pod). helm --wait reads the pod state at any   *)
(* time between the pod start and the crash.                               *)
(*                                                                         *)
(* Fix  = "none": today. No rotation.                                      *)
(*        "tmp" : rotate in the merged tmp vars.yaml (after :702). The CLI *)
(*                saves it to /var/lib/openreplay only after helm (:719).  *)
(*        "disk": rotate /var/lib/openreplay/vars.yaml before helm, as     *)
(*                check_clickhouse_password does (:500).                   *)
(* Probe = TRUE: chalice has a readinessProbe, so a pod is Ready only after*)
(*        the secret check. Today it has none (measured on the VM).        *)
(* Start = "v1": openreplay -u from v1.28.0. "v2": openreplay -R on v2.0.0,*)
(*        the image does not change.                                       *)
(* Enforce = TRUE: chalice v2 exits on a short key. FALSE: it only warns   *)
(*        (#5410), so a v2 install can run with a short key.               *)
(* Checksum = TRUE: the pod template has a hash of the JWT values. A pod   *)
(*        reads secretKeyRef env values only at container start, and helm  *)
(*        restarts it only when the pod template changes.                  *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Fix, Probe, MaxStops, Start, Enforce, Checksum

ASSUME /\ Fix \in {"none", "tmp", "disk"} /\ Probe \in BOOLEAN /\ MaxStops \in Nat
       /\ Start \in {"v1", "v2"} /\ Enforce \in BOOLEAN /\ Checksum \in BOOLEAN

Long(v) == v > 0

(* --algorithm JwtSecretUpgrade
variables
  diskVars = 0,        \* /var/lib/openreplay/vars.yaml
  tmpVars = 0,         \* merged vars.yaml in the tmp dir, lost on a stop
  secret = 0,          \* Secret app/or-secrets (jwt-secret, ...)
  release = Start,     \* chalice image of the deployed helm revision
  prevSecret = 0,      \* helm --atomic rollback target
  prevRelease = Start,
  pod = "up",          \* chalice pod: "starting" | "up" | "crash"
  podSecret = 0,       \* key in the env of the running chalice container
  result = "none",     \* last CLI result: "none" | "ok" | "err"
  stops = 0,           \* CLI stops (kill, ssh drop, CLI self-update, CH gate)
  nextId = 1,
  logouts = 0;         \* each change of the cluster Secret logs out all users

define
  \* Without a readinessProbe a running container is Ready, so helm --wait
  \* passes while chalice still runs its startup secret check.
  HelmSeesReady == IF Probe THEN pod = "up" ELSE pod \in {"starting", "up"}
  HelmSeesFail  == pod = "crash"

  \* The CLI reports success only when chalice works.
  NoFalseSuccess == (result = "ok" /\ pod \in {"up", "crash"}) => pod = "up"
  \* Users log out one time only.
  AtMostOneLogout == logouts <= 1
  \* A later "openreplay -r" applies vars.yaml. It must not bring back a
  \* short secret that the cluster no longer has.
  DiskNotBehindCluster == Long(secret) => Long(diskVars)
  \* A running pod uses the key of the Secret. Else a new or scaled pod
  \* (or assist) signs with another key, and tokens fail between them.
  NoStaleKey == pod = "up" => podSecret = secret
  \* Helm restarts a pod only when its pod template changes.
  Restarts(s1, r1, s2, r2) == r1 # r2 \/ (Checksum /\ s1 # s2)
  \* Reach only: must fail, else the design passes because it never rotates.
  NeverRotated == logouts = 0

  EventuallyOk == <>(result = "ok")
end define;

fair process cli = "cli"
begin
Run:
  while result # "ok" do
    \* c1: rotate on disk, before helm.
    C1:
      either
        if Fix = "disk" /\ ~Long(diskVars) then
          diskVars := nextId;
          nextId := nextId + 1;
        end if;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    \* c2: :692-:704 copy vars.yaml to tmp and merge (old values win).
    C2:
      either
        if Fix = "tmp" /\ ~Long(diskVars) then
          tmpVars := nextId;
          nextId := nextId + 1;
        else
          tmpVars := diskVars;
        end if;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    \* c3: helm upgrade. A changed pod template restarts the pod.
    C3:
      either
        \* Test before the writes: a later statement in a step sees new values.
        if Restarts(secret, release, tmpVars, "v2") then
          pod := "starting";
        end if;
        if secret # tmpVars then
          logouts := logouts + 1;
        end if;
        prevSecret := secret;
        prevRelease := release;
        secret := tmpVars;
        release := "v2";
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    \* c4: helm --wait. On a timeout, --atomic rolls back.
    C4:
      either
        await HelmSeesReady;
      or
        await HelmSeesFail;
        if secret # prevSecret then
          logouts := logouts + 1;
        end if;
        if Restarts(secret, release, prevSecret, prevRelease) then
          pod := "starting";
        end if;
        secret := prevSecret;
        release := prevRelease;
        result := "err";
        goto Run;
      or
        await stops < MaxStops; stops := stops + 1; goto Run;
      end either;
    \* c5: :719 save the merged vars.yaml to /var/lib/openreplay.
    C5:
      diskVars := tmpVars;
      result := "ok";
  end while;
end process;

fair process kubelet = "kubelet"
begin
K:
  while pc["cli"] # "Done" \/ pod # "up" do
    await pod \in {"starting", "crash"};
    if pod = "starting" then
      \* chalice v1.28.0 has no length check. A new container reads the Secret.
      podSecret := secret;
      pod := IF release = "v1" \/ ~Enforce \/ Long(secret) THEN "up" ELSE "crash";
    else
      \* CrashLoopBackOff: a new container reads the Secret again.
      pod := "starting";
    end if;
  end while;
end process;

end algorithm; *)
\* BEGIN TRANSLATION (chksum(pcal) = "564b829f" /\ chksum(tla) = "1fb0b8d1")
VARIABLES pc, diskVars, tmpVars, secret, release, prevSecret, prevRelease, 
          pod, podSecret, result, stops, nextId, logouts

(* define statement *)
HelmSeesReady == IF Probe THEN pod = "up" ELSE pod \in {"starting", "up"}
HelmSeesFail  == pod = "crash"


NoFalseSuccess == (result = "ok" /\ pod \in {"up", "crash"}) => pod = "up"

AtMostOneLogout == logouts <= 1


DiskNotBehindCluster == Long(secret) => Long(diskVars)


NoStaleKey == pod = "up" => podSecret = secret

Restarts(s1, r1, s2, r2) == r1 # r2 \/ (Checksum /\ s1 # s2)

NeverRotated == logouts = 0

EventuallyOk == <>(result = "ok")


vars == << pc, diskVars, tmpVars, secret, release, prevSecret, prevRelease, 
           pod, podSecret, result, stops, nextId, logouts >>

ProcSet == {"cli"} \cup {"kubelet"}

Init == (* Global variables *)
        /\ diskVars = 0
        /\ tmpVars = 0
        /\ secret = 0
        /\ release = Start
        /\ prevSecret = 0
        /\ prevRelease = Start
        /\ pod = "up"
        /\ podSecret = 0
        /\ result = "none"
        /\ stops = 0
        /\ nextId = 1
        /\ logouts = 0
        /\ pc = [self \in ProcSet |-> CASE self = "cli" -> "Run"
                                        [] self = "kubelet" -> "K"]

Run == /\ pc["cli"] = "Run"
       /\ IF result # "ok"
             THEN /\ pc' = [pc EXCEPT !["cli"] = "C1"]
             ELSE /\ pc' = [pc EXCEPT !["cli"] = "Done"]
       /\ UNCHANGED << diskVars, tmpVars, secret, release, prevSecret, 
                       prevRelease, pod, podSecret, result, stops, nextId, 
                       logouts >>

C1 == /\ pc["cli"] = "C1"
      /\ \/ /\ IF Fix = "disk" /\ ~Long(diskVars)
                  THEN /\ diskVars' = nextId
                       /\ nextId' = nextId + 1
                  ELSE /\ TRUE
                       /\ UNCHANGED << diskVars, nextId >>
            /\ pc' = [pc EXCEPT !["cli"] = "C2"]
            /\ stops' = stops
         \/ /\ stops < MaxStops
            /\ stops' = stops + 1
            /\ pc' = [pc EXCEPT !["cli"] = "Run"]
            /\ UNCHANGED <<diskVars, nextId>>
      /\ UNCHANGED << tmpVars, secret, release, prevSecret, prevRelease, pod, 
                      podSecret, result, logouts >>

C2 == /\ pc["cli"] = "C2"
      /\ \/ /\ IF Fix = "tmp" /\ ~Long(diskVars)
                  THEN /\ tmpVars' = nextId
                       /\ nextId' = nextId + 1
                  ELSE /\ tmpVars' = diskVars
                       /\ UNCHANGED nextId
            /\ pc' = [pc EXCEPT !["cli"] = "C3"]
            /\ stops' = stops
         \/ /\ stops < MaxStops
            /\ stops' = stops + 1
            /\ pc' = [pc EXCEPT !["cli"] = "Run"]
            /\ UNCHANGED <<tmpVars, nextId>>
      /\ UNCHANGED << diskVars, secret, release, prevSecret, prevRelease, pod, 
                      podSecret, result, logouts >>

C3 == /\ pc["cli"] = "C3"
      /\ \/ /\ IF Restarts(secret, release, tmpVars, "v2")
                  THEN /\ pod' = "starting"
                  ELSE /\ TRUE
                       /\ pod' = pod
            /\ IF secret # tmpVars
                  THEN /\ logouts' = logouts + 1
                  ELSE /\ TRUE
                       /\ UNCHANGED logouts
            /\ prevSecret' = secret
            /\ prevRelease' = release
            /\ secret' = tmpVars
            /\ release' = "v2"
            /\ pc' = [pc EXCEPT !["cli"] = "C4"]
            /\ stops' = stops
         \/ /\ stops < MaxStops
            /\ stops' = stops + 1
            /\ pc' = [pc EXCEPT !["cli"] = "Run"]
            /\ UNCHANGED <<secret, release, prevSecret, prevRelease, pod, logouts>>
      /\ UNCHANGED << diskVars, tmpVars, podSecret, result, nextId >>

C4 == /\ pc["cli"] = "C4"
      /\ \/ /\ HelmSeesReady
            /\ pc' = [pc EXCEPT !["cli"] = "C5"]
            /\ UNCHANGED <<secret, release, pod, result, stops, logouts>>
         \/ /\ HelmSeesFail
            /\ IF secret # prevSecret
                  THEN /\ logouts' = logouts + 1
                  ELSE /\ TRUE
                       /\ UNCHANGED logouts
            /\ IF Restarts(secret, release, prevSecret, prevRelease)
                  THEN /\ pod' = "starting"
                  ELSE /\ TRUE
                       /\ pod' = pod
            /\ secret' = prevSecret
            /\ release' = prevRelease
            /\ result' = "err"
            /\ pc' = [pc EXCEPT !["cli"] = "Run"]
            /\ stops' = stops
         \/ /\ stops < MaxStops
            /\ stops' = stops + 1
            /\ pc' = [pc EXCEPT !["cli"] = "Run"]
            /\ UNCHANGED <<secret, release, pod, result, logouts>>
      /\ UNCHANGED << diskVars, tmpVars, prevSecret, prevRelease, podSecret, 
                      nextId >>

C5 == /\ pc["cli"] = "C5"
      /\ diskVars' = tmpVars
      /\ result' = "ok"
      /\ pc' = [pc EXCEPT !["cli"] = "Run"]
      /\ UNCHANGED << tmpVars, secret, release, prevSecret, prevRelease, pod, 
                      podSecret, stops, nextId, logouts >>

cli == Run \/ C1 \/ C2 \/ C3 \/ C4 \/ C5

K == /\ pc["kubelet"] = "K"
     /\ IF pc["cli"] # "Done" \/ pod # "up"
           THEN /\ pod \in {"starting", "crash"}
                /\ IF pod = "starting"
                      THEN /\ podSecret' = secret
                           /\ pod' = (IF release = "v1" \/ ~Enforce \/ Long(secret) THEN "up" ELSE "crash")
                      ELSE /\ pod' = "starting"
                           /\ UNCHANGED podSecret
                /\ pc' = [pc EXCEPT !["kubelet"] = "K"]
           ELSE /\ pc' = [pc EXCEPT !["kubelet"] = "Done"]
                /\ UNCHANGED << pod, podSecret >>
     /\ UNCHANGED << diskVars, tmpVars, secret, release, prevSecret, 
                     prevRelease, result, stops, nextId, logouts >>

kubelet == K

(* Allow infinite stuttering to prevent deadlock on termination. *)
Terminating == /\ \A self \in ProcSet: pc[self] = "Done"
               /\ UNCHANGED vars

Next == cli \/ kubelet
           \/ Terminating

Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(cli)
        /\ WF_vars(kubelet)

Termination == <>(\A self \in ProcSet: pc[self] = "Done")

\* END TRANSLATION 
=============================================================================
