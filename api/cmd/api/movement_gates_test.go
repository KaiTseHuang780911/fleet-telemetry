package main

import (
	"testing"

	"github.com/KaiTseHuang780911/fleet-telemetry/api/internal/store"
)

// ADR-014 §5 forbids a new constant for moving status: it reads StillSpeedMps,
// which is already one of the five gates ADR-012 equalised across the server and
// the device. This is what holds the API's movement reads to that.
//
// The failure it guards against is not hypothetical. ADR-012 exists because the
// two stop detectors were fed differently filtered evidence and consequently
// disagreed by +20.3 s over 68 pairs — a difference that measured the filters
// rather than the detectors. A movement rule with its own threshold would
// reintroduce exactly that, one axis over.
func TestMovementGatesShareDerivationsThresholds(t *testing.T) {
	derived := deriveConfig()
	gates := movementGates()

	if gates.StillSpeedMps != derived.StillSpeedMps {
		t.Errorf(
			"movement StillSpeedMps = %v, derivation = %v — ADR-014 §5 says these are one constant",
			gates.StillSpeedMps, derived.StillSpeedMps,
		)
	}
	if gates.MaxAccuracyM != derived.MaxAccuracyM {
		t.Errorf(
			"movement MaxAccuracyM = %v, derivation = %v — a movement read that accepts evidence "+
				"stop detection rejects is the second detector ADR-012 warns about",
			gates.MaxAccuracyM, derived.MaxAccuracyM,
		)
	}
}

// The horizon defaults to the package constant unless the environment says
// otherwise. It is the one genuinely new number here; 7e adds the test that
// holds it above ADR-014 §6's backstop, which is the constraint that matters.
func TestMovementHorizonDefaultsToThePackageConstant(t *testing.T) {
	if got := movementGates().Horizon; got != store.DefaultMovementHorizon {
		t.Errorf("horizon = %v, want %v", got, store.DefaultMovementHorizon)
	}
}

// The environment override exists for the horizon and deliberately not for the
// two shared gates. DERIVE_STILL_SPEED_MPS already moves both sides together;
// a MOVEMENT_STILL_SPEED_MPS would be the knob that lets a deployment pull them
// apart, which is the thing §5 is written to prevent.
func TestMovementHorizonIsTheOnlyMovementSpecificSetting(t *testing.T) {
	t.Setenv("DERIVE_STILL_SPEED_MPS", "2.5")

	gates := movementGates()
	if gates.StillSpeedMps != 2.5 {
		t.Errorf("StillSpeedMps = %v, want 2.5 — movement must follow derivation's setting", gates.StillSpeedMps)
	}
	if got := deriveConfig().StillSpeedMps; got != gates.StillSpeedMps {
		t.Errorf("derivation = %v, movement = %v: one setting moved only one of them", got, gates.StillSpeedMps)
	}
}
