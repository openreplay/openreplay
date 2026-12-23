------------------------------- MODULE UpdateTag -------------------------------
(***************************************************************************)
(* A merge to main moves the release tag (v2.0.0) to main and publishes   *)
(* the helm chart if scripts/helmcharts changed since the last publish.    *)
(*                                                                         *)
(* A commit is a number: commit i is the i-th merge to main. Charts is the *)
(* set of commits that change scripts/helmcharts.                          *)
(*                                                                         *)
(* Actor: one workflow run per commit. In the design the run has 2 jobs:   *)
(* tag, then publish (needs: tag). One action = one git or registry call.  *)
(*                                                                         *)
(* Environment:                                                            *)
(*  - GitHub delivers the runs late and in any order.                      *)
(*  - Concurrency group: one running run, one pending run. A new run      *)
(*    cancels the pending run (cancel-in-progress: false).                 *)
(*  - A run can crash after any write (runner lost, API error). The run   *)
(*    is red, and a human reruns it. A rerun queues like a new run.       *)
(*                                                                         *)
(* Trigger = "pr"  : pull_request closed. A fork run has no secrets, so   *)
(*                   its tag push fails, also on a rerun.                  *)
(*           "push": push to main. Every run has secrets.                  *)
(* Serial  = the workflow has a concurrency group.                         *)
(* Head    = the run tags the tip of main with a lease on the old tag     *)
(*           sha, not its own event commit.                                *)
(* Before  = "input" : publish diffs from the tag sha that the run read.   *)
(*           "gittag": publish diffs from the latest chart git tag         *)
(*                     (openreplay-X.Y.N), as chart-releaser does.         *)
(* TagFirst = the run creates the chart git tag before the helm push.      *)
(*                                                                         *)
(* Not modelled: patch-build-old.yaml moves other tags (v1.28.0) and uses *)
(* other chart git tags (openreplay-1.28.N), so it shares no state here. *)
(***************************************************************************)
EXTENDS Naturals, Sequences, TLC

CONSTANTS N, Fork, Charts, Trigger, Serial, Head, Before, TagFirst, MaxCrash

ASSUME /\ N \in Nat \ {0}
       /\ Fork \subseteq 1..N /\ Charts \subseteq 1..N
       /\ Trigger \in {"pr", "push"} /\ Serial \in BOOLEAN /\ Head \in BOOLEAN
       /\ Before \in {"input", "gittag"} /\ TagFirst \in BOOLEAN
       /\ MaxCrash \in Nat

Commits == 1..N
NoRun == N + 1                       \* empty slot in the concurrency group
Max(S) == CHOOSE x \in S : \A y \in S : x >= y
LastChart == IF Charts = {} THEN 0 ELSE Max(Charts)
\* git diff a b -- scripts/helmcharts is not empty
Changed(a, b) == \E c \in Charts : (a < c /\ c <= b) \/ (b < c /\ c <= a)
NoSecrets(i) == Trigger = "pr" /\ i \in Fork

(* --algorithm UpdateTag
variables
  main = 0,              \* tip of main
  tag = 0,               \* release tag v2.0.0; 0 = release commit
  chartTag = 0,          \* latest chart git tag openreplay-X.Y.N: its commit
  registry = <<>>,       \* source commit of each chart version in ECR
  utRun = NoRun,         \* concurrency group: running run
  utPend = NoRun,        \*                    pending run
  cancelled = [i \in Commits |-> FALSE],
  crashes = 0;

define
  LastPub == IF registry = <<>> THEN 0 ELSE registry[Len(registry)]

  TypeOK ==
    /\ main \in 0..N /\ tag \in 0..N /\ chartTag \in 0..N
    /\ utRun \in Commits \cup {NoRun} /\ utPend \in Commits \cup {NoRun}
    /\ crashes \in 0..MaxCrash

  \* Rules (always true)
  NoStalePublish ==       \* a new chart version never has older content
    \A k \in 2..Len(registry) : registry[k] >= registry[k - 1]
  ChartTagHonest ==       \* the chart git tag never claims a publish that did not happen
    chartTag <= LastPub
  TagMonotone == [][tag' >= tag]_tag

  \* Rules (at some time, with fairness)
  TagReachesHead == <>[](tag = N)
  PublishCovers == <>[](LastPub >= LastChart)

  \* reach: the design must get here, or it passes because it does nothing
  NeverFinished == ~(/\ \A i \in Commits : pc[i] = "Done"
                     /\ tag = N /\ LastPub >= LastChart)
end define;

macro crash() begin
  await crashes < MaxCrash;
  crashes := crashes + 1;
  failed := TRUE;
  goto Finish;
end macro;

fair process merge = 0
begin
  M: while main < N do
       main := main + 1;
     end while;
end process;

fair process run \in Commits
variables sha = 0, before = 0, from = 0, src = 0, failed = FALSE;
begin
  Deliver:
    await main >= self;
    if Serial then
      if utRun = NoRun then utRun := self;
      else
        if utPend # NoRun then cancelled[utPend] := TRUE; end if;
        utPend := self;
      end if;
    end if;
  Wait:
    await ~Serial \/ utRun = self \/ cancelled[self];
    if cancelled[self] then
      cancelled[self] := FALSE;
      goto Done;
    end if;
  \* job tag
  Checkout:
    sha := IF Head THEN main ELSE self;    \* git fetch origin main
  ReadTag:
    before := tag;                         \* git rev-parse refs/tags/v2.0.0
  PushTag:
    if NoSecrets(self) then
      goto Finish;                         \* red, a rerun fails the same way
    elsif Head /\ tag # before then
      failed := TRUE;                      \* lease rejects the push
      goto Finish;
    else
      either tag := sha; or crash(); end either;
    end if;
  \* job publish
  PubFrom:
    either
      from := IF Before = "gittag" THEN chartTag ELSE before;
      src := tag;                          \* checkout refs/tags/v2.0.0
    or crash();
    end either;
  PubStep1:
    if Changed(from, src) then
      if TagFirst then
        either chartTag := src; or crash(); end either;
      else
        either registry := Append(registry, src); or crash(); end either;
      end if;
    else
      goto Finish;
    end if;
  PubStep2:
    if TagFirst then
      either registry := Append(registry, src); or crash(); end either;
    else
      either chartTag := src; or crash(); end either;
    end if;
  Finish:
    if Serial /\ utRun = self then
      utRun := utPend;
      utPend := NoRun;
    end if;
  Rerun:
    if failed then
      failed := FALSE;
      goto Deliver;
    end if;
end process;

end algorithm; *)
\* BEGIN TRANSLATION
VARIABLES pc, main, tag, chartTag, registry, utRun, utPend, cancelled, 
          crashes

(* define statement *)
LastPub == IF registry = <<>> THEN 0 ELSE registry[Len(registry)]

TypeOK ==
  /\ main \in 0..N /\ tag \in 0..N /\ chartTag \in 0..N
  /\ utRun \in Commits \cup {NoRun} /\ utPend \in Commits \cup {NoRun}
  /\ crashes \in 0..MaxCrash


NoStalePublish ==
  \A k \in 2..Len(registry) : registry[k] >= registry[k - 1]
ChartTagHonest ==
  chartTag <= LastPub
TagMonotone == [][tag' >= tag]_tag


TagReachesHead == <>[](tag = N)
PublishCovers == <>[](LastPub >= LastChart)


NeverFinished == ~(/\ \A i \in Commits : pc[i] = "Done"
                   /\ tag = N /\ LastPub >= LastChart)

VARIABLES sha, before, from, src, failed

vars == << pc, main, tag, chartTag, registry, utRun, utPend, cancelled, 
           crashes, sha, before, from, src, failed >>

ProcSet == {0} \cup (Commits)

Init == (* Global variables *)
        /\ main = 0
        /\ tag = 0
        /\ chartTag = 0
        /\ registry = <<>>
        /\ utRun = NoRun
        /\ utPend = NoRun
        /\ cancelled = [i \in Commits |-> FALSE]
        /\ crashes = 0
        (* Process run *)
        /\ sha = [self \in Commits |-> 0]
        /\ before = [self \in Commits |-> 0]
        /\ from = [self \in Commits |-> 0]
        /\ src = [self \in Commits |-> 0]
        /\ failed = [self \in Commits |-> FALSE]
        /\ pc = [self \in ProcSet |-> CASE self = 0 -> "M"
                                        [] self \in Commits -> "Deliver"]

M == /\ pc[0] = "M"
     /\ IF main < N
           THEN /\ main' = main + 1
                /\ pc' = [pc EXCEPT ![0] = "M"]
           ELSE /\ pc' = [pc EXCEPT ![0] = "Done"]
                /\ main' = main
     /\ UNCHANGED << tag, chartTag, registry, utRun, utPend, cancelled, 
                     crashes, sha, before, from, src, failed >>

merge == M

Deliver(self) == /\ pc[self] = "Deliver"
                 /\ main >= self
                 /\ IF Serial
                       THEN /\ IF utRun = NoRun
                                  THEN /\ utRun' = self
                                       /\ UNCHANGED << utPend, cancelled >>
                                  ELSE /\ IF utPend # NoRun
                                             THEN /\ cancelled' = [cancelled EXCEPT ![utPend] = TRUE]
                                             ELSE /\ TRUE
                                                  /\ UNCHANGED cancelled
                                       /\ utPend' = self
                                       /\ utRun' = utRun
                       ELSE /\ TRUE
                            /\ UNCHANGED << utRun, utPend, cancelled >>
                 /\ pc' = [pc EXCEPT ![self] = "Wait"]
                 /\ UNCHANGED << main, tag, chartTag, registry, crashes, sha, 
                                 before, from, src, failed >>

Wait(self) == /\ pc[self] = "Wait"
              /\ ~Serial \/ utRun = self \/ cancelled[self]
              /\ IF cancelled[self]
                    THEN /\ cancelled' = [cancelled EXCEPT ![self] = FALSE]
                         /\ pc' = [pc EXCEPT ![self] = "Done"]
                    ELSE /\ pc' = [pc EXCEPT ![self] = "Checkout"]
                         /\ UNCHANGED cancelled
              /\ UNCHANGED << main, tag, chartTag, registry, utRun, utPend, 
                              crashes, sha, before, from, src, failed >>

Checkout(self) == /\ pc[self] = "Checkout"
                  /\ sha' = [sha EXCEPT ![self] = IF Head THEN main ELSE self]
                  /\ pc' = [pc EXCEPT ![self] = "ReadTag"]
                  /\ UNCHANGED << main, tag, chartTag, registry, utRun, utPend, 
                                  cancelled, crashes, before, from, src, 
                                  failed >>

ReadTag(self) == /\ pc[self] = "ReadTag"
                 /\ before' = [before EXCEPT ![self] = tag]
                 /\ pc' = [pc EXCEPT ![self] = "PushTag"]
                 /\ UNCHANGED << main, tag, chartTag, registry, utRun, utPend, 
                                 cancelled, crashes, sha, from, src, failed >>

PushTag(self) == /\ pc[self] = "PushTag"
                 /\ IF NoSecrets(self)
                       THEN /\ pc' = [pc EXCEPT ![self] = "Finish"]
                            /\ UNCHANGED << tag, crashes, failed >>
                       ELSE /\ IF Head /\ tag # before[self]
                                  THEN /\ failed' = [failed EXCEPT ![self] = TRUE]
                                       /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                       /\ UNCHANGED << tag, crashes >>
                                  ELSE /\ \/ /\ tag' = sha[self]
                                             /\ pc' = [pc EXCEPT ![self] = "PubFrom"]
                                             /\ UNCHANGED <<crashes, failed>>
                                          \/ /\ crashes < MaxCrash
                                             /\ crashes' = crashes + 1
                                             /\ failed' = [failed EXCEPT ![self] = TRUE]
                                             /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                             /\ tag' = tag
                 /\ UNCHANGED << main, chartTag, registry, utRun, utPend, 
                                 cancelled, sha, before, from, src >>

PubFrom(self) == /\ pc[self] = "PubFrom"
                 /\ \/ /\ from' = [from EXCEPT ![self] = IF Before = "gittag" THEN chartTag ELSE before[self]]
                       /\ src' = [src EXCEPT ![self] = tag]
                       /\ pc' = [pc EXCEPT ![self] = "PubStep1"]
                       /\ UNCHANGED <<crashes, failed>>
                    \/ /\ crashes < MaxCrash
                       /\ crashes' = crashes + 1
                       /\ failed' = [failed EXCEPT ![self] = TRUE]
                       /\ pc' = [pc EXCEPT ![self] = "Finish"]
                       /\ UNCHANGED <<from, src>>
                 /\ UNCHANGED << main, tag, chartTag, registry, utRun, utPend, 
                                 cancelled, sha, before >>

PubStep1(self) == /\ pc[self] = "PubStep1"
                  /\ IF Changed(from[self], src[self])
                        THEN /\ IF TagFirst
                                   THEN /\ \/ /\ chartTag' = src[self]
                                              /\ pc' = [pc EXCEPT ![self] = "PubStep2"]
                                              /\ UNCHANGED <<crashes, failed>>
                                           \/ /\ crashes < MaxCrash
                                              /\ crashes' = crashes + 1
                                              /\ failed' = [failed EXCEPT ![self] = TRUE]
                                              /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                              /\ UNCHANGED chartTag
                                        /\ UNCHANGED registry
                                   ELSE /\ \/ /\ registry' = Append(registry, src[self])
                                              /\ pc' = [pc EXCEPT ![self] = "PubStep2"]
                                              /\ UNCHANGED <<crashes, failed>>
                                           \/ /\ crashes < MaxCrash
                                              /\ crashes' = crashes + 1
                                              /\ failed' = [failed EXCEPT ![self] = TRUE]
                                              /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                              /\ UNCHANGED registry
                                        /\ UNCHANGED chartTag
                        ELSE /\ pc' = [pc EXCEPT ![self] = "Finish"]
                             /\ UNCHANGED << chartTag, registry, crashes, 
                                             failed >>
                  /\ UNCHANGED << main, tag, utRun, utPend, cancelled, sha, 
                                  before, from, src >>

PubStep2(self) == /\ pc[self] = "PubStep2"
                  /\ IF TagFirst
                        THEN /\ \/ /\ registry' = Append(registry, src[self])
                                   /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                   /\ UNCHANGED <<crashes, failed>>
                                \/ /\ crashes < MaxCrash
                                   /\ crashes' = crashes + 1
                                   /\ failed' = [failed EXCEPT ![self] = TRUE]
                                   /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                   /\ UNCHANGED registry
                             /\ UNCHANGED chartTag
                        ELSE /\ \/ /\ chartTag' = src[self]
                                   /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                   /\ UNCHANGED <<crashes, failed>>
                                \/ /\ crashes < MaxCrash
                                   /\ crashes' = crashes + 1
                                   /\ failed' = [failed EXCEPT ![self] = TRUE]
                                   /\ pc' = [pc EXCEPT ![self] = "Finish"]
                                   /\ UNCHANGED chartTag
                             /\ UNCHANGED registry
                  /\ UNCHANGED << main, tag, utRun, utPend, cancelled, sha, 
                                  before, from, src >>

Finish(self) == /\ pc[self] = "Finish"
                /\ IF Serial /\ utRun = self
                      THEN /\ utRun' = utPend
                           /\ utPend' = NoRun
                      ELSE /\ TRUE
                           /\ UNCHANGED << utRun, utPend >>
                /\ pc' = [pc EXCEPT ![self] = "Rerun"]
                /\ UNCHANGED << main, tag, chartTag, registry, cancelled, 
                                crashes, sha, before, from, src, failed >>

Rerun(self) == /\ pc[self] = "Rerun"
               /\ IF failed[self]
                     THEN /\ failed' = [failed EXCEPT ![self] = FALSE]
                          /\ pc' = [pc EXCEPT ![self] = "Deliver"]
                     ELSE /\ pc' = [pc EXCEPT ![self] = "Done"]
                          /\ UNCHANGED failed
               /\ UNCHANGED << main, tag, chartTag, registry, utRun, utPend, 
                               cancelled, crashes, sha, before, from, src >>

run(self) == Deliver(self) \/ Wait(self) \/ Checkout(self) \/ ReadTag(self)
                \/ PushTag(self) \/ PubFrom(self) \/ PubStep1(self)
                \/ PubStep2(self) \/ Finish(self) \/ Rerun(self)

(* Allow infinite stuttering to prevent deadlock on termination. *)
Terminating == /\ \A self \in ProcSet: pc[self] = "Done"
               /\ UNCHANGED vars

Next == merge
           \/ (\E self \in Commits: run(self))
           \/ Terminating

Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(merge)
        /\ \A self \in Commits : WF_vars(run(self))

Termination == <>(\A self \in ProcSet: pc[self] = "Done")

\* END TRANSLATION
===============================================================================
