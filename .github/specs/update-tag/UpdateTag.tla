------------------------------- MODULE UpdateTag -------------------------------
(***************************************************************************)
(* update-tag.yaml moves the release tag to main and starts                *)
(* helm-publish.yaml, which publishes a chart if it changed in             *)
(* (before, tag] (scripts/helmcharts/publish-patch.sh).                     *)
(*                                                                         *)
(* A commit is a number: commit i lands on main as the i-th merge. Charts  *)
(* is the set of commits that change scripts/helmcharts.                   *)
(*                                                                         *)
(* Actors: one update-tag run per commit, and the helm-publish runs.       *)
(* The environment delivers the run events in any order, loses a           *)
(* helm-publish dispatch (gh API error, crash after the tag push; a human *)
(* then reruns the red run), and                                           *)
(* applies the GitHub concurrency rule: one running run and one pending    *)
(* run in a group; a new run cancels the pending one.                      *)
(*                                                                         *)
(* Trigger   = "pr"  : pull_request closed. Fork runs get no secrets, so   *)
(*                     the tag push fails (run 51090412113).               *)
(*             "push": push to main. Every run gets secrets.               *)
(* Serial    = update-tag has a concurrency group.                         *)
(* Head      = the run tags main HEAD at run time, not its event commit.   *)
(* PubBefore = "input": helm-publish diffs from the dispatch input.        *)
(*             "last" : helm-publish diffs from the source commit of the   *)
(*                      last published chart.                              *)
(***************************************************************************)
EXTENDS Naturals, Sequences, TLC

CONSTANTS N, Fork, Charts, Trigger, Serial, Head, PubBefore, MaxLost

ASSUME /\ N \in Nat \ {0}
       /\ Fork \subseteq 1..N /\ Charts \subseteq 1..N
       /\ Trigger \in {"pr", "push"} /\ Serial \in BOOLEAN /\ Head \in BOOLEAN
       /\ PubBefore \in {"input", "last"} /\ MaxLost \in Nat

Commits == 1..N
NoRun == N + 1                       \* empty slot in a concurrency group
Max(S) == CHOOSE x \in S : \A y \in S : x >= y
LastChart == IF Charts = {} THEN 0 ELSE Max(Charts)
\* git diff a b -- scripts/helmcharts is not empty
Changed(a, b) == \E c \in Charts : (a < c /\ c <= b) \/ (b < c /\ c <= a)
NoSecrets(i) == Trigger = "pr" /\ i \in Fork

(* --algorithm UpdateTag
variables
  main = 0,              \* main HEAD
  tag = 0,               \* release tag (v2.0.0), 0 = release commit
  utRun = NoRun,         \* update-tag group: running run
  utPend = NoRun,        \*                   pending run
  cancelled = [i \in Commits |-> FALSE],
  pubRun = NoRun,        \* helm-publish group: before of the running run
  pubPend = NoRun,       \*                     before of the pending run
  lost = 0,              \* lost dispatches
  published = <<>>,      \* source commit of each published chart
  lastPub = 0;           \* source commit of the last published chart

define
  TypeOK ==
    /\ main \in 0..N /\ tag \in 0..N
    /\ utRun \in Commits \cup {NoRun} /\ utPend \in Commits \cup {NoRun}
    /\ pubRun \in 0..NoRun /\ pubPend \in 0..NoRun
    /\ lost \in 0..MaxLost /\ lastPub \in 0..N

  NoStalePublish ==
    \A k \in 2..Len(published) : published[k] >= published[k - 1]

  Settled == main = N /\ \A i \in Commits : pc[i] = "Done"
                      /\ pubRun = NoRun /\ pubPend = NoRun
  TagReachesHead == <>[](tag = N)
  PublishCovers == <>[](lastPub >= LastChart)
  TagMonotone == [][tag' >= tag]_tag

  \* reach: the design must get here, or it passes by doing nothing
  NeverFinished == ~(Settled /\ tag = N /\ lastPub >= LastChart)
end define;

macro dispatch(b) begin
  if pubRun = NoRun then pubRun := b;
  else pubPend := b;     \* cancels the pending publish, if any
  end if;
end macro;

fair process merge = 0
begin
  M: while main < N do
       main := main + 1;
     end while;
end process;

fair process ut \in Commits
variables sha = 0, before = 0, failed = FALSE;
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
    if cancelled[self] then goto Done; end if;
  Checkout:
    sha := IF Head THEN main ELSE self;
  ReadTag:
    before := tag;
  PushTag:
    if ~NoSecrets(self) then
      tag := sha;
  Dispatch:
      either
        dispatch(before);
      or
        \* gh API error, or the runner dies after the tag push: the run is red
        await lost < MaxLost;
        lost := lost + 1;
        failed := TRUE;
      end either;
    end if;
  Finish:
    if Serial then
      utRun := utPend;
      utPend := NoRun;
    end if;
  Rerun:
    \* a human reruns a red run; it queues again like a new run
    if failed then
      failed := FALSE;
      goto Deliver;
    end if;
end process;

fair process pub = N + 2
variables src = 0, from = 0;
begin
  P: while TRUE do
       await pubRun # NoRun;
  PCheckout:
       src := tag;
  PFrom:
       from := IF PubBefore = "last" THEN lastPub ELSE pubRun;
  PPublish:
       if Changed(from, src) then
         published := Append(published, src);
         lastPub := src;
       end if;
  PEnd:
       pubRun := pubPend;
       pubPend := NoRun;
     end while;
end process;

end algorithm; *)
\* BEGIN TRANSLATION
VARIABLES pc, main, tag, utRun, utPend, cancelled, pubRun, pubPend, lost, 
          published, lastPub

(* define statement *)
TypeOK ==
  /\ main \in 0..N /\ tag \in 0..N
  /\ utRun \in Commits \cup {NoRun} /\ utPend \in Commits \cup {NoRun}
  /\ pubRun \in 0..NoRun /\ pubPend \in 0..NoRun
  /\ lost \in 0..MaxLost /\ lastPub \in 0..N

NoStalePublish ==
  \A k \in 2..Len(published) : published[k] >= published[k - 1]

Settled == main = N /\ \A i \in Commits : pc[i] = "Done"
                    /\ pubRun = NoRun /\ pubPend = NoRun
TagReachesHead == <>[](tag = N)
PublishCovers == <>[](lastPub >= LastChart)
TagMonotone == [][tag' >= tag]_tag


NeverFinished == ~(Settled /\ tag = N /\ lastPub >= LastChart)

VARIABLES sha, before, failed, src, from

vars == << pc, main, tag, utRun, utPend, cancelled, pubRun, pubPend, lost, 
           published, lastPub, sha, before, failed, src, from >>

ProcSet == {0} \cup (Commits) \cup {N + 2}

Init == (* Global variables *)
        /\ main = 0
        /\ tag = 0
        /\ utRun = NoRun
        /\ utPend = NoRun
        /\ cancelled = [i \in Commits |-> FALSE]
        /\ pubRun = NoRun
        /\ pubPend = NoRun
        /\ lost = 0
        /\ published = <<>>
        /\ lastPub = 0
        (* Process ut *)
        /\ sha = [self \in Commits |-> 0]
        /\ before = [self \in Commits |-> 0]
        /\ failed = [self \in Commits |-> FALSE]
        (* Process pub *)
        /\ src = 0
        /\ from = 0
        /\ pc = [self \in ProcSet |-> CASE self = 0 -> "M"
                                        [] self \in Commits -> "Deliver"
                                        [] self = N + 2 -> "P"]

M == /\ pc[0] = "M"
     /\ IF main < N
           THEN /\ main' = main + 1
                /\ pc' = [pc EXCEPT ![0] = "M"]
           ELSE /\ pc' = [pc EXCEPT ![0] = "Done"]
                /\ main' = main
     /\ UNCHANGED << tag, utRun, utPend, cancelled, pubRun, pubPend, lost, 
                     published, lastPub, sha, before, failed, src, from >>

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
                 /\ UNCHANGED << main, tag, pubRun, pubPend, lost, published, 
                                 lastPub, sha, before, failed, src, from >>

Wait(self) == /\ pc[self] = "Wait"
              /\ ~Serial \/ utRun = self \/ cancelled[self]
              /\ IF cancelled[self]
                    THEN /\ pc' = [pc EXCEPT ![self] = "Done"]
                    ELSE /\ pc' = [pc EXCEPT ![self] = "Checkout"]
              /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, 
                              pubPend, lost, published, lastPub, sha, before, 
                              failed, src, from >>

Checkout(self) == /\ pc[self] = "Checkout"
                  /\ sha' = [sha EXCEPT ![self] = IF Head THEN main ELSE self]
                  /\ pc' = [pc EXCEPT ![self] = "ReadTag"]
                  /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, 
                                  pubPend, lost, published, lastPub, before, 
                                  failed, src, from >>

ReadTag(self) == /\ pc[self] = "ReadTag"
                 /\ before' = [before EXCEPT ![self] = tag]
                 /\ pc' = [pc EXCEPT ![self] = "PushTag"]
                 /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, 
                                 pubPend, lost, published, lastPub, sha, 
                                 failed, src, from >>

PushTag(self) == /\ pc[self] = "PushTag"
                 /\ IF ~NoSecrets(self)
                       THEN /\ tag' = sha[self]
                            /\ pc' = [pc EXCEPT ![self] = "Dispatch"]
                       ELSE /\ pc' = [pc EXCEPT ![self] = "Finish"]
                            /\ tag' = tag
                 /\ UNCHANGED << main, utRun, utPend, cancelled, pubRun, 
                                 pubPend, lost, published, lastPub, sha, 
                                 before, failed, src, from >>

Dispatch(self) == /\ pc[self] = "Dispatch"
                  /\ \/ /\ IF pubRun = NoRun
                              THEN /\ pubRun' = before[self]
                                   /\ UNCHANGED pubPend
                              ELSE /\ pubPend' = before[self]
                                   /\ UNCHANGED pubRun
                        /\ UNCHANGED <<lost, failed>>
                     \/ /\ lost < MaxLost
                        /\ lost' = lost + 1
                        /\ failed' = [failed EXCEPT ![self] = TRUE]
                        /\ UNCHANGED <<pubRun, pubPend>>
                  /\ pc' = [pc EXCEPT ![self] = "Finish"]
                  /\ UNCHANGED << main, tag, utRun, utPend, cancelled, 
                                  published, lastPub, sha, before, src, from >>

Finish(self) == /\ pc[self] = "Finish"
                /\ IF Serial
                      THEN /\ utRun' = utPend
                           /\ utPend' = NoRun
                      ELSE /\ TRUE
                           /\ UNCHANGED << utRun, utPend >>
                /\ pc' = [pc EXCEPT ![self] = "Rerun"]
                /\ UNCHANGED << main, tag, cancelled, pubRun, pubPend, lost, 
                                published, lastPub, sha, before, failed, src, 
                                from >>

Rerun(self) == /\ pc[self] = "Rerun"
               /\ IF failed[self]
                     THEN /\ failed' = [failed EXCEPT ![self] = FALSE]
                          /\ pc' = [pc EXCEPT ![self] = "Deliver"]
                     ELSE /\ pc' = [pc EXCEPT ![self] = "Done"]
                          /\ UNCHANGED failed
               /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, 
                               pubPend, lost, published, lastPub, sha, before, 
                               src, from >>

ut(self) == Deliver(self) \/ Wait(self) \/ Checkout(self) \/ ReadTag(self)
               \/ PushTag(self) \/ Dispatch(self) \/ Finish(self)
               \/ Rerun(self)

P == /\ pc[N + 2] = "P"
     /\ pubRun # NoRun
     /\ pc' = [pc EXCEPT ![N + 2] = "PCheckout"]
     /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, pubPend, 
                     lost, published, lastPub, sha, before, failed, src, from >>

PCheckout == /\ pc[N + 2] = "PCheckout"
             /\ src' = tag
             /\ pc' = [pc EXCEPT ![N + 2] = "PFrom"]
             /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, 
                             pubPend, lost, published, lastPub, sha, before, 
                             failed, from >>

PFrom == /\ pc[N + 2] = "PFrom"
         /\ from' = (IF PubBefore = "last" THEN lastPub ELSE pubRun)
         /\ pc' = [pc EXCEPT ![N + 2] = "PPublish"]
         /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, pubPend, 
                         lost, published, lastPub, sha, before, failed, src >>

PPublish == /\ pc[N + 2] = "PPublish"
            /\ IF Changed(from, src)
                  THEN /\ published' = Append(published, src)
                       /\ lastPub' = src
                  ELSE /\ TRUE
                       /\ UNCHANGED << published, lastPub >>
            /\ pc' = [pc EXCEPT ![N + 2] = "PEnd"]
            /\ UNCHANGED << main, tag, utRun, utPend, cancelled, pubRun, 
                            pubPend, lost, sha, before, failed, src, from >>

PEnd == /\ pc[N + 2] = "PEnd"
        /\ pubRun' = pubPend
        /\ pubPend' = NoRun
        /\ pc' = [pc EXCEPT ![N + 2] = "P"]
        /\ UNCHANGED << main, tag, utRun, utPend, cancelled, lost, published, 
                        lastPub, sha, before, failed, src, from >>

pub == P \/ PCheckout \/ PFrom \/ PPublish \/ PEnd

(* Allow infinite stuttering to prevent deadlock on termination. *)
Terminating == /\ \A self \in ProcSet: pc[self] = "Done"
               /\ UNCHANGED vars

Next == merge \/ pub
           \/ (\E self \in Commits: ut(self))
           \/ Terminating

Spec == /\ Init /\ [][Next]_vars
        /\ WF_vars(merge)
        /\ \A self \in Commits : WF_vars(ut(self))
        /\ WF_vars(pub)

Termination == <>(\A self \in ProcSet: pc[self] = "Done")

\* END TRANSLATION
===============================================================================
