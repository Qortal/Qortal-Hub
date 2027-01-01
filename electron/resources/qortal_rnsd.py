"""rnsd as Hub starts it: Reticulum's own, set up like the bridge, and hubs from
before Reticulum 1.6 know it again after a break."""

import sys

import RNS
from RNS.Utilities import rnsd

import qortal_old_hubs
import qortal_stamps

if __name__ == "__main__":
    if "--version" not in sys.argv:
        qortal_stamps.set_up(RNS)
        qortal_old_hubs.install(RNS, log=RNS.log)
    rnsd.main()
