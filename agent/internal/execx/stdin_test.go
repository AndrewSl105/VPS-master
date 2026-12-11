package execx

import (
	"io"
	"testing"
	"time"
)

type blockingReader struct{ ch chan struct{} }

func (b blockingReader) Read([]byte) (int, error) { <-b.ch; return 0, io.EOF }

// A command whose stdin never ends must still be killable, and Wait must return.
func TestKillWithBlockedStdin(t *testing.T) {
	p, err := Start(Spec{Cmd: "cat", Stdin: blockingReader{make(chan struct{})}, Stdout: io.Discard})
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(100 * time.Millisecond)
	p.Kill()
	done := make(chan int, 1)
	go func() { code, _, _ := p.Wait(); done <- code }()
	select {
	case code := <-done:
		if code == 0 {
			t.Fatalf("exit code 0 after kill")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("Wait hung after kill")
	}
}
