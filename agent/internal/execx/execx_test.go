package execx

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"
)

func TestAllowlist(t *testing.T) {
	p := Policy{StackDir: "/var/lib/panel-node/stack", Roots: []string{"/var/lib/panel-node", "/etc/panel-node"}}
	ok := [][]string{
		{"docker", "ps"}, {"tar", "-x"}, {"tar", "-x", "-C", "/var/lib/panel-node/projects/app/repo"}, {"cat"},
		{"cat", "/var/lib/panel-node/projects/app/.env"}, {"sh", "/var/lib/panel-node/stack/up.sh"}, {"systemctl", "restart", "docker"},
	}
	for _, c := range ok {
		if err := p.Check(c[0], c[1:]); err != nil {
			t.Errorf("%v: %v", c, err)
		}
	}
	bad := [][]string{
		{"rm", "-rf", "/"}, {"bash", "-c", "id"}, {"sh", "-c", "id"}, {"sh", "/tmp/x.sh"}, {"sh", "/var/lib/panel-node/stack/../../../tmp/x"},
		{"systemctl", "stop", "sshd"}, {"curl", "x"}, {"cat", "/etc/shadow"}, {"cat", "../../etc/shadow"},
		{"tar", "-cf", "-", "/etc"}, {"tar", "--file=/etc/passwd", "-t"}, {"tar", "-C", "/var/lib/panel-node/../../etc", "-x"},
	}
	for _, c := range bad {
		if err := p.Check(c[0], c[1:]); !errors.Is(err, ErrNotAllowed) {
			t.Errorf("%v: expected not allowed, got %v", c, err)
		}
	}
}

func TestCleanEnvAndExitCode(t *testing.T) {
	t.Setenv("AGENT_SECRET", "leak")
	var out bytes.Buffer
	code, err := Run(context.Background(), Spec{Cmd: "sh", Args: []string{"-c", "env; exit 3"}, Env: map[string]string{"EXTRA": "1"}, Stdout: &out})
	if err != nil || code != 3 {
		t.Fatalf("code %d err %v", code, err)
	}
	if strings.Contains(out.String(), "AGENT_SECRET") || !strings.Contains(out.String(), "EXTRA=1") {
		t.Fatalf("env not clean: %s", out.String())
	}
	if _, err := Start(Spec{Cmd: "true", Env: map[string]string{"A;B": "x"}}); err == nil {
		t.Fatal("expected invalid env name error")
	}
}

func TestKillTakesTheWholeProcessGroup(t *testing.T) {
	pidFile := filepath.Join(t.TempDir(), "pid")
	p, err := Start(Spec{Cmd: "sh", Args: []string{"-c", "sleep 30 & echo $! > " + pidFile + "; wait"}})
	if err != nil {
		t.Fatal(err)
	}
	var child int
	for i := 0; i < 50 && child == 0; i++ {
		time.Sleep(50 * time.Millisecond)
		b, _ := os.ReadFile(pidFile)
		child, _ = strconv.Atoi(strings.TrimSpace(string(b)))
	}
	if child == 0 {
		t.Fatal("child never started")
	}
	p.Kill()
	code, _, _ := p.Wait()
	if code == 0 {
		t.Fatal("expected a non-zero exit after kill")
	}
	time.Sleep(200 * time.Millisecond)
	if syscall.Kill(child, 0) == nil {
		t.Fatalf("grandchild %d survived the group kill", child)
	}
}
