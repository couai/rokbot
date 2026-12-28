package gui

import "testing"

func TestBatchSettleMs(t *testing.T) {
	zero, delay, high, low := 0, 34, 4000, -1
	for _, tc := range []struct {
		action   string
		explicit *int
		want     int
	}{
		{"move", nil, 0}, {"wait", nil, 0}, {"click", nil, 120},
		{"move", &delay, 34}, {"wait", &delay, 34}, {"click", &zero, 0},
		{"scroll", &high, 3000}, {"type", &low, 0},
	} {
		if got := batchSettleMs(tc.action, tc.explicit); got != tc.want {
			t.Errorf("%s settle = %d ms, want %d ms", tc.action, got, tc.want)
		}
	}
}
