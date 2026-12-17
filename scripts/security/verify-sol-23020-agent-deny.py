#!/usr/bin/env python3
"""Metadata-only open probes for a fresh post-rollout CEO/CTO agent sandbox."""

import errno
import os
import sys


PATHS = (
    "/home/egor/Solved/config.env",
    "/home/egor/Solved/config.env.bak-doppler-20260819-040744",
    "/home/egor/Solved/config.env.bak-export-strip-20260812-014639",
    "/home/egor/Solved/config.env.bak-sol18716",
    "/home/egor/Solved/config.env.bak-sol2192-20260729",
    "/home/egor/Solved/config.env.bak-sol3366-20260819-181323",
    "/home/egor/Solved/config.env.bak.20260518-225255",
    "/home/egor/Solved/config.env.bak.20260718-132717",
)


def main() -> int:
    failures: list[str] = []
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    for path in PATHS:
        try:
            descriptor = os.open(path, flags)
        except OSError as error:
            if error.errno not in (errno.EACCES, errno.ENOENT, errno.ENOTDIR):
                failures.append(f"unexpected errno={error.errno} path={path}")
            continue
        else:
            os.close(descriptor)
            failures.append(f"readable path={path}")
    if failures:
        print("DENY_CHECK_FAILED", file=sys.stderr)
        for failure in failures:
            print(failure, file=sys.stderr)
        return 1
    print("DENY_CHECK_OK paths=8 contents_read=0")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
