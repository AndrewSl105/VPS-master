package conn

import (
	"testing"
	"time"
)

func TestBackoffScheduleAndJitter(t *testing.T) {
	want := []time.Duration{1, 2, 5, 10, 30, 60}
	for i, d := range Backoff {
		if d != want[i]*time.Second {
			t.Fatalf("step %d: %v", i, d)
		}
	}
	for i := 0; i < 1000; i++ {
		j := Jittered(10 * time.Second)
		if j < 8*time.Second || j > 12*time.Second {
			t.Fatalf("jitter out of ±20%%: %v", j)
		}
	}
}
