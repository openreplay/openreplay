import argparse
import logging

from decouple import config

logging.basicConfig(level=config("LOGLEVEL", default="INFO"), force=True)

parser = argparse.ArgumentParser(
    description="Turn queued audits (public.audits) into reports: claim, generate, store, email")
parser.add_argument("--once", action="store_true", help="Drain the queue, then exit")
parser.add_argument("--audit-id", help="Run this one queued audit, then exit")
parser.add_argument("--local", metavar="DIR",
                    help="Run --audit-id on this machine into DIR: the databases are read, never written "
                         "(report, HTML, PDF and email are files in DIR); see audits/local.py")
parser.add_argument("--models", help="With --local: one report per model from the same evidence (main[/fast])")
parser.add_argument("--review", type=int, help="With --local: sessions the AI reviews (default: by sample size)")
parser.add_argument("--db", choices=("direct", "tunnel"), default="direct",
                    help="With --local: direct = the settings in the environment / .env; "
                         "tunnel = a read-only SSH tunnel (TUNNEL_* in .env)")

if __name__ == "__main__":
    args = parser.parse_args()
    if args.local:
        from audits import local

        exit(local.main(args.audit_id, args.local, models=args.models, review=args.review, db_mode=args.db))
    if args.models or args.review or args.db != "direct":
        parser.error("--models, --review and --db go with --local")
    from audits import worker

    exit(worker.main(audit_id=args.audit_id, once=args.once))
