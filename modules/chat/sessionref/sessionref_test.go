package sessionref

import "testing"

// Ids are fabricated: the shape of a Tether session id, naming no real session.
func TestParseAndNormalize(t *testing.T) {
	for _, tc := range []struct{ ref, want string }{
		{"worker.mz0aaaa1bbbb2c", "worker.mz0aaaa1bbbb2c"},
		{"  sample-seat.mz0aaaa1bbbb2c ", "sample-seat.mz0aaaa1bbbb2c"},
		{"tether.session:example-launch.mz0aaaa1bbbb3d", "example-launch.mz0aaaa1bbbb3d"},
		{"tether:session/worker.mz0aaaa1bbbb2c", "worker.mz0aaaa1bbbb2c"},
		{"session:worker.mz0aaaa1bbbb2c", "worker.mz0aaaa1bbbb2c"},
		// Not session ids.
		{"worker.mz0aaaa1bbbb2", ""},   // 13 after the dot
		{"worker.mz0aaaa1bbbb2cd", ""}, // 15
		{"worker.abcdefghijklmn", ""},  // no digit
		{"worker.12345678901234", ""},  // no letter
		{"Worker.mz0aaaa1bbbb2c", ""},  // upper-case seat
		{"worker.MZ0AAAA1BBBB2C", ""},  // upper-case tail
		{"9worker.mz0aaaa1bbbb2c", ""}, // seat starts with a digit
		{"notes/worker.mz0aaaa1bbbb2c", ""},
		{`C:\runs\worker.mz0aaaa1bbbb2c`, ""},
		{"example.com", ""},
		{"", ""},
	} {
		if got := Normalize(tc.ref); got != tc.want {
			t.Errorf("Normalize(%q) = %q, want %q", tc.ref, got, tc.want)
		}
		id, ok := Parse(tc.ref, "")
		if ok != (tc.want != "") || id != tc.want {
			t.Errorf("Parse(%q) = %q %v, want %q", tc.ref, id, ok, tc.want)
		}
	}
	if s := Seat("example-launch.mz0aaaa1bbbb3d"); s != "example-launch" {
		t.Errorf("Seat = %q", s)
	}
}
