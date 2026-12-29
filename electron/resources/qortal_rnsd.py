"""rnsd as Hub starts it: Reticulum's own, set up like the bridge."""

import sys

import RNS
from RNS.Utilities import rnsd

import qortal_stamps

if __name__ == "__main__":
    if "--version" not in sys.argv:
        qortal_stamps.set_up(RNS)
    rnsd.main()
